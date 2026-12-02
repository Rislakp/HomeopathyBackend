const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { hasStoredFile } = require('../controllers/courseController');

test('file resources without a stored file are dropped; stored ones are kept', () => {
  // What a failed PDF upload saved (both copies 404 for students).
  assert.equal(hasStoredFile({ title: 'mo', url: 'pg 5 Q.pdf' }), false);
  assert.equal(hasStoredFile({ title: 'pg 5 Q.pdf', url: 'https://api.whitecoat.academy/uploads/pg 5 Q.pdf' }), false);
  assert.equal(hasStoredFile({ title: 'x', url: '/uploads/missing.pdf' }), false);
  assert.equal(hasStoredFile({ title: 'only a title' }), false);

  // Stored files.
  assert.equal(hasStoredFile({ title: 'a', s3Key: 'pdfs/1794-abc-notes.pdf', storageProvider: 's3' }), true);
  assert.equal(hasStoredFile({ title: 'a', url: 'pdfs/1794-abc-notes.pdf' }), true);
  assert.equal(hasStoredFile({ title: 'a', url: 'https://whitecoat-media-prod.s3.us-east-1.amazonaws.com/pdfs/1794-abc-notes.pdf' }), true);
  assert.equal(hasStoredFile({ title: 'a', url: 'https://res.cloudinary.com/demo/raw/upload/v1/notes.pdf' }), true);
  assert.equal(hasStoredFile({ title: 'a', url: 'https://api.whitecoat.academy/uploads/pdfs/1794-abc-notes.pdf' }), true);
});

test('an old file stored on this server under /uploads is kept', (t) => {
  const dir = path.join(__dirname, '..', 'uploads');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `test-stored-${process.pid}.pdf`);
  fs.writeFileSync(file, '%PDF');
  t.after(() => fs.rmSync(file, { force: true }));
  const name = path.basename(file);
  assert.equal(hasStoredFile({ title: 'old', url: `/uploads/${name}` }), true);
  assert.equal(hasStoredFile({ title: 'old', url: `https://api.whitecoat.academy/uploads/${name}` }), true);
  assert.equal(hasStoredFile({ title: 'escape', url: '/uploads/../server.js' }), false);
});

test('students do not get file entries that were never stored (lesson "mo")', async () => {
  const { addSignedS3MediaUrls, getCurriculumItems } = require('../controllers/studentCurriculumController');
  const course = {
    courseId: 'CRS-000090',
    modules: [{
      _id: 'm1',
      lessons: [{
        _id: 'l1',
        lessonTitle: 'mo',
        lessonType: 'PDF Notes',
        pdfNotes: [
          { title: 'pg 5 Q.pdf', url: 'https://api.whitecoat.academy/uploads/pg 5 Q.pdf' },
          { title: 'mo', url: 'pg 5 Q.pdf' },
          { title: 'notes.pdf', storageProvider: 's3', s3Key: 'pdfs/1796100000000-abcd1234-notes.pdf' },
        ],
      }],
    }],
  };
  if (typeof getCurriculumItems === 'function') {
    assert.equal(getCurriculumItems(JSON.parse(JSON.stringify(course))).length, 1, 'progress counts only the stored PDF');
  }
  const served = await addSignedS3MediaUrls(JSON.parse(JSON.stringify(course)));
  const notes = served.modules[0].lessons[0].pdfNotes;
  assert.equal(notes.length, 1);
  assert.equal(notes[0].title, 'notes.pdf');
});
