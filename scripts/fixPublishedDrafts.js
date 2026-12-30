require('dotenv').config({ path: require('path').join(__dirname, '../.env') });

const mongoose = require('mongoose');
const Course = require('../models/Course');

const applyChanges = process.argv.includes('--apply');
const invalidArgs = process.argv.slice(2).filter((arg) => arg !== '--apply');

async function main() {
  if (invalidArgs.length > 0) {
    throw new Error(`Unknown argument(s): ${invalidArgs.join(', ')}`);
  }

  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    throw new Error('MONGO_URI is not set in .env.');
  }

  await mongoose.connect(mongoUri);

  const filter = { status: { $regex: /^published$/i }, isDraft: true };
  const brokenCourses = await Course.find(filter)
    .select('_id courseId courseTitle status isDraft')
    .lean();

  console.log(`Mode: ${applyChanges ? 'APPLY' : 'DRY-RUN'}`);
  console.log(`Matching courses: ${brokenCourses.length}`);
  for (const course of brokenCourses) {
    console.log(JSON.stringify({
      _id: String(course._id),
      courseId: course.courseId,
      courseTitle: course.courseTitle,
      status: course.status,
      isDraft: course.isDraft,
    }));
  }

  console.log(`Summary: ${brokenCourses.length} course(s) would have isDraft set to false.`);

  if (applyChanges && brokenCourses.length > 0) {
    const ids = brokenCourses.map((course) => course._id);
    const result = await Course.updateMany(
      { _id: { $in: ids }, status: { $regex: /^published$/i }, isDraft: true },
      { $set: { isDraft: false } },
    );
    console.log(`Applied repair: ${result.modifiedCount} course(s) updated.`);
  } else if (applyChanges) {
    console.log('Applied repair: no matching courses to update.');
  }
}

main()
  .catch((error) => {
    console.error(`Repair script failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.connection.close();
    }
  });
