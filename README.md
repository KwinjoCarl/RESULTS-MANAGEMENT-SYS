# Results Portal — Student Results Management System

A web application where **lecturers upload individual student result documents (PDF or Word)** and **students view and download their own results**, built with Node.js, Express and SQLite.

## Features

- **Homepage** — public landing page describing the system (no login required)
- **Registration** — Name, Surname, Username, Email, Password + Confirm Password, and an account type (Student / Lecturer). Students also enter their registration number
- **Login** — Username + password; users are redirected to the right dashboard based on their role
- **Lecturer dashboard** — upload a single student's result as a **PDF (.pdf) or Word (.doc, .docx)** document. The lecturer filters/searches the **registered students** in the system and picks the one the result belongs to, plus subject, academic year and semester (marks/grade optional). Lecturers see all results they have uploaded with filters by student/subject/semester/year, can view or download the attached documents, replace them via Edit, or Delete them
- **Student dashboard** — students see only their own results, filtered by subject, semester and year. Each result has a **View** button that opens the uploaded document **in its exact original format** directly in the portal (PDFs are displayed with the browser's built-in viewer, .docx files are rendered in-page with the same layout as the original document), plus **Download** (the byte-identical original file) and **Print** options. Legacy .doc files are offered as a download.
- Passwords are hashed with bcrypt, uploads are validated (type, size and file signature), and every route is role-protected

## Requirements

- Node.js 18 or newer

## Setup

```bash
npm install
npm start
```

Then open <http://localhost:3000>. For development with auto-restart: `npm run dev`.

## Demo accounts (seeded on first run)

| Role     | Username    | Password      |
| -------- | ----------- | ------------- |
| Lecturer | lecturer1   | password123   |
| Student  | student1    | password123 (reg. no. STU001) |

## Uploading results

1. On the lecturer dashboard, use the **Filter students** box to search the registered students by name or registration number
2. Choose the student, subject, academic year and semester
3. Optionally enter marks and a grade (the grade is auto-calculated from marks: A ≥ 80, B ≥ 70, C ≥ 60, D ≥ 50, else F)
4. Attach the student's result document — only `.pdf`, `.doc` and `.docx` files up to 10 MB are accepted
5. Uploading again for the same student/subject/semester/year replaces the existing document

## Database (SQLite, stored in `data/results.db`)

- **users** — id, name, surname, username, email, password (hashed), role, reg_number
- **subjects** — id, name, code
- **results** — id, student_id, subject_id, lecturer_id, semester, year, grade, marks, file_path, file_name

Uploaded documents are stored in `data/uploads/`.

## Tech stack

Express, EJS, better-sqlite3, express-session, bcryptjs, multer, docx-preview (browser side, vendored in `public/vendor/`).
