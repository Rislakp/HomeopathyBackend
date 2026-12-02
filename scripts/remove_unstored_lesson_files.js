#!/usr/bin/env node
/**
 * Lists (and with --apply, removes) lesson PDF notes, assignments and
 * attachments that point at no stored file: entries saved with just a file
 * name after a failed upload. Students see them as broken, duplicated items.
 *
 * Usage:
 *   node scripts/remove_unstored_lesson_files.js            # list only, changes nothing
 *   node scripts/remove_unstored_lesson_files.js --apply    # remove the listed entries
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const { hasStoredFile, FILE_LISTS } = require('../utils/storedFile');

const APPLY = process.argv.includes('--apply');

async function main() {
  await connectDB();
  const courses = mongoose.connection.db.collection('courses');
  let found = 0;
  let changedCourses = 0;

  for await (const course of courses.find({}, { projection: { courseId: 1, title: 1, modules: 1 } })) {
    const unset = {};
    (course.modules || []).forEach((mod, mi) => {
      (mod.lessons || []).forEach((lesson, li) => {
        for (const field of FILE_LISTS) {
          const list = lesson[field];
          if (!Array.isArray(list)) continue;
          const kept = list.filter(hasStoredFile);
          if (kept.length === list.length) continue;
          for (const item of list.filter((x) => !hasStoredFile(x))) {
            found += 1;
            console.info(`${course.courseId || course._id} | ${lesson.lessonTitle || '(untitled)'} | ${field} | "${item.title || item.name || ''}" -> ${JSON.stringify(String(item.url || item.secure_url || '').split('?')[0])}`);
          }
          unset[`modules.${mi}.lessons.${li}.${field}`] = kept;
        }
      });
    });
    if (APPLY && Object.keys(unset).length) {
      await courses.updateOne({ _id: course._id }, { $set: unset });
      changedCourses += 1;
    }
  }

  console.info(`\n${found} broken file entr${found === 1 ? 'y' : 'ies'} found.`);
  if (APPLY) console.info(`Removed from ${changedCourses} course(s).`);
  else if (found) console.info('Nothing changed. Run again with --apply to remove them.');
}

main()
  .catch((err) => {
    console.error('Stopped:', err.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect().catch(() => {}));
