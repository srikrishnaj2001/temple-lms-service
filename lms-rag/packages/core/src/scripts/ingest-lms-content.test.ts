import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildLessonText, lessonSourceId } from './ingest-lms-content.js'

const base = {
  lessonId: 12,
  title: 'Participant Workbook',
  description: null,
  summary: null,
  mainText: null,
  resourceType: 'PDF',
  contentId: 45,
  moduleId: 3,
  courseId: 1,
  tenantId: '00000000-0000-0000-0000-000000000000',
  moduleTitle: 'Welcoming Guests',
  courseTitle: 'Visitor Reception & Orientation',
}

test('lesson source ids mirror the video id shape', () => {
  assert.equal(lessonSourceId({ contentType: 'RESOURCE', lessonId: 12, contentId: 45 }), 'resource:12:content:45')
  assert.equal(lessonSourceId({ contentType: 'READ', lessonId: 3, contentId: 7 }), 'read:3:content:7')
  assert.equal(lessonSourceId({ contentType: 'AUDIO', lessonId: 2, contentId: 9 }), 'audio:2:content:9')
})

test('a PDF lesson indexes its summary and full text with its place in the course', () => {
  const text = buildLessonText({
    ...base,
    contentType: 'RESOURCE',
    summary: '<p>How to <strong>greet</strong> visitors.</p>',
    mainText: 'Page 1. Always smile and offer water.',
  })
  assert.match(text, /^# Participant Workbook/)
  assert.match(text, /PDF document in course "Visitor Reception & Orientation" → module "Welcoming Guests"/)
  assert.match(text, /## Summary\n\nHow to greet visitors\./)
  assert.doesNotMatch(text, /<strong>/)
  assert.match(text, /## Full text\n\nPage 1\. Always smile and offer water\./)
})

test('a reading body stored as HTML becomes plain text', () => {
  const text = buildLessonText({
    ...base,
    contentType: 'READ',
    resourceType: null,
    title: 'Darshan etiquette',
    mainText: '<h2>Before entering</h2><p>Remove footwear.</p><ul><li>Silence phones</li></ul>',
  })
  assert.match(text, /Reading in course/)
  assert.match(text, /Remove footwear\./)
  assert.match(text, /- Silence phones/)
  assert.doesNotMatch(text, /<p>|<li>/)
})

test('an audio lesson labels its transcript', () => {
  const text = buildLessonText({ ...base, contentType: 'AUDIO', resourceType: null, mainText: 'Hare Krishna, welcome to the kirtan.' })
  assert.match(text, /Audio lesson in course/)
  assert.match(text, /## Transcript\n\nHare Krishna/)
})

test('a lesson with nothing but a title is not indexed on its own', () => {
  assert.equal(buildLessonText({ ...base, contentType: 'AUDIO', resourceType: null }), '')
  assert.equal(buildLessonText({ ...base, contentType: 'RESOURCE', description: '   ', summary: '<p></p>' }), '')
})
