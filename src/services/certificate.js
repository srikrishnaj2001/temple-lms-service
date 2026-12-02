'use strict';

/**
 * Course completion certificates.
 *
 * A port of the learner website's src/lib/certificate.mjs and its
 * /api/certificate/[courseId] eligibility rules, so the mobile app (which has
 * no Next.js server) can download the same PDF from the API. Keep the two in
 * step: same layout, same font, same rules.
 */

const { readFile } = require('node:fs/promises');
const path = require('node:path');
const fontkit = require('@pdf-lib/fontkit');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { QueryTypes } = require('sequelize');
const { sequelize, Quiz, QuizQuestion, QuizOption, QuizAttempt } = require('../../models');
const { isCompleteQuizSubmission } = require('./quizSubmission');

const FONT_PATH = path.join(__dirname, '../assets/fonts/NotoSans-Regular.ttf');

class CertificateTextError extends Error {}

// Wrap at words where possible, including names without spaces. Never truncate
// a learner's name or shrink it to unreadable text to make it fit.
function fitCertificateText(text, font, preferredSize, maxWidth, maxLines) {
  const value = String(text).normalize('NFC').replace(/\s+/gu, ' ').trim();
  const supported = new Set(font.getCharacterSet());
  if ([...value].some(char => !supported.has(char.codePointAt(0)))) {
    throw new CertificateTextError('The certificate font does not support a character in the name or course title. Please contact support for a certificate in your script.');
  }
  for (let size = preferredSize; size >= 14; size -= 1) {
    const lines = [];
    let line = '';
    for (const word of value.split(' ')) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      line = '';
      for (const char of word) {
        if (font.widthOfTextAtSize(line + char, size) > maxWidth) {
          lines.push(line);
          line = '';
        }
        line += char;
      }
    }
    if (line) lines.push(line);
    if (lines.length <= maxLines) return { lines, size };
  }
  throw new CertificateTextError('The name or course title is too long to fit on a certificate. Please contact support.');
}

let fontBytesPromise = null;
function loadFont() {
  if (!fontBytesPromise) {
    fontBytesPromise = readFile(FONT_PATH).catch((error) => {
      fontBytesPromise = null;
      throw error;
    });
  }
  return fontBytesPromise;
}

async function createCertificate({ name, courseTitle, issuedAt = new Date() }) {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const textFont = await pdf.embedFont(await loadFont(), { subset: true });
  const headingFont = await pdf.embedFont(StandardFonts.TimesRomanBold);
  const page = pdf.addPage([842, 595]);
  const { width, height } = page.getSize();
  const ink = rgb(0.09, 0.09, 0.11);
  const muted = rgb(0.36, 0.38, 0.41);
  const gold = rgb(0.71, 0.55, 0.15);

  pdf.setTitle(`Certificate of completion - ${courseTitle}`);
  pdf.setSubject(`Awarded to ${name}`);
  pdf.setCreationDate(issuedAt);
  for (const [inset, borderWidth] of [[24, 3], [36, 1]]) {
    page.drawRectangle({ x: inset, y: inset, width: width - inset * 2,
      height: height - inset * 2, borderColor: gold, borderWidth });
  }
  const center = (text, y, size, color = ink, font = textFont) => {
    page.drawText(text, { x: (width - font.widthOfTextAtSize(text, size)) / 2, y, size, color, font });
  };
  const block = (text, centerY, preferredSize, color) => {
    const { lines, size } = fitCertificateText(text, textFont, preferredSize, width - 140, 3);
    const lineHeight = size * 1.3;
    lines.forEach((line, i) => center(line, centerY + ((lines.length - 1) / 2 - i) * lineHeight, size, color));
  };

  center('CERTIFICATE OF COMPLETION', 465, 28, ink, headingFont);
  center('This certifies that', 415, 14, muted);
  block(name, 343, 32, gold);
  center('has successfully completed the course', 267, 14, muted);
  block(courseTitle, 203, 22, ink);
  center(`Issued ${issuedAt.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })}`, 100, 12, muted);
  return pdf.save();
}

/**
 * The website's rules: every lesson of the course completed (at least one
 * lesson), and a published course final assessment that the learner has fully
 * submitted, whatever the score.
 *
 * Returns { ok: true, courseTitle } or { ok: false, status, error }.
 */
async function checkCertificateEligibility(userId, courseId) {
  const [enrollment] = await sequelize.query(`
    SELECT e.id, c.title AS "courseTitle"
    FROM enrollments e
    JOIN courses c ON c.id = e."courseId"
    WHERE e."courseId" = :courseId AND e."userId" = :userId AND e."deletedAt" IS NULL
    LIMIT 1
  `, { replacements: { courseId, userId }, type: QueryTypes.SELECT });
  if (!enrollment) return { ok: false, status: 404, error: 'Course not found' };

  // The same lessons the course library lists: every live lesson in a live module.
  const [counts] = await sequelize.query(`
    SELECT
      COUNT(ct.id)::int AS "total",
      COUNT(ct.id) FILTER (WHERE ecp.status = 'COMPLETED')::int AS "completed"
    FROM modules m
    JOIN contents ct ON ct."moduleId" = m.id AND ct."deletedAt" IS NULL
    LEFT JOIN "enrollmentContentProgress" ecp
      ON ecp."contentId" = ct.id AND ecp."enrollmentId" = :enrollmentId
    WHERE m."courseId" = :courseId AND m."deletedAt" IS NULL
  `, { replacements: { courseId, enrollmentId: enrollment.id }, type: QueryTypes.SELECT });
  if (!(counts.total > 0 && counts.completed === counts.total)) {
    return { ok: false, status: 403, error: 'Course is not yet complete' };
  }

  const courseFinal = await Quiz.findOne({
    where: { courseId, isPublished: true },
    attributes: ['id'],
    include: [{ model: QuizQuestion, as: 'questions', attributes: ['id'],
      include: [{ model: QuizOption, as: 'options', attributes: ['id'] }] }],
  });
  const finalAttempt = courseFinal ? await QuizAttempt.findOne({
    where: { quizId: courseFinal.id, userId },
    attributes: ['answers'],
    order: [['completedAt', 'DESC'], ['id', 'DESC']],
  }) : null;
  const submitted = Boolean(finalAttempt && isCompleteQuizSubmission(courseFinal.questions, finalAttempt.answers));
  if (!courseFinal || !submitted) {
    return { ok: false, status: 403, error: 'Submit the final assessment to unlock your certificate.' };
  }

  return { ok: true, courseTitle: enrollment.courseTitle || 'Course' };
}

module.exports = { CertificateTextError, fitCertificateText, createCertificate, checkCertificateEligibility };
