// Single source of truth for the grading scale, shared by server and client
// (the client gets the same table injected into pages that need it).

const GRADE_SCALE = [
  { grade: 'A', min: 80, max: 100, points: 4.0 },
  { grade: 'B', min: 70, max: 79.99, points: 3.0 },
  { grade: 'C', min: 60, max: 69.99, points: 2.0 },
  { grade: 'D', min: 50, max: 59.99, points: 1.0 },
  { grade: 'F', min: 0, max: 49.99, points: 0.0 },
];

function gradeFromMarks(marks) {
  if (marks == null || !Number.isFinite(marks)) return null;
  for (const band of GRADE_SCALE) {
    if (marks >= band.min && marks <= band.max) return band.grade;
  }
  return null;
}

function gradePoints(grade) {
  if (!grade) return null;
  const base = String(grade).charAt(0).toUpperCase();
  const band = GRADE_SCALE.find((g) => g.grade === base);
  return band ? band.points : null;
}

// Normalise an optional grade string; returns null when blank, or a validated
// value like 'A' / 'B+'. Throws nothing — caller decides how to report errors.
function normaliseGrade(raw) {
  const grade = (raw || '').toString().trim().toUpperCase();
  if (!grade) return null;
  return /^[ABCDF][+-]?$/.test(grade) ? grade : undefined;
}

// Simple unweighted GPA over a set of results (mean of grade points)
function gpaFor(results) {
  const graded = results.filter((r) => r.grade && r.marks != null);
  if (!graded.length) return null;
  const total = graded.reduce((sum, r) => sum + gradePoints(r.grade), 0);
  return (total / graded.length).toFixed(2);
}

function averageFor(results) {
  const marked = results.filter((r) => r.marks != null);
  if (!marked.length) return null;
  return (marked.reduce((sum, r) => sum + r.marks, 0) / marked.length).toFixed(1);
}

module.exports = { GRADE_SCALE, gradeFromMarks, gradePoints, normaliseGrade, gpaFor, averageFor };
