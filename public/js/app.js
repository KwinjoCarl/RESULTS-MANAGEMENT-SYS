// Results Portal - small client-side enhancements

document.addEventListener('DOMContentLoaded', () => {
  // Show/hide the registration number field based on the selected role
  const roleInputs = document.querySelectorAll('input[name="role"]');
  const regField = document.querySelector('.reg-field');
  if (roleInputs.length && regField) {
    const sync = () => {
      const selected = document.querySelector('input[name="role"]:checked');
      const isStudent = selected && selected.value === 'student';
      regField.classList.toggle('hidden', !isStudent);
      regField.querySelector('input').required = isStudent;
    };
    roleInputs.forEach((r) => r.addEventListener('change', sync));
    sync();
  }

  // Student picker search: filter the registered students dropdown
  const studentSearch = document.getElementById('student_search');
  const studentSelect = document.getElementById('student_id');
  if (studentSearch && studentSelect) {
    studentSearch.addEventListener('input', () => {
      const q = studentSearch.value.trim().toLowerCase();
      Array.from(studentSelect.options).forEach((opt) => {
        if (!opt.value) return; // keep the placeholder option
        opt.hidden = q !== '' && !(opt.dataset.search || '').includes(q);
      });
      if (studentSelect.selectedOptions[0] && studentSelect.selectedOptions[0].hidden) {
        studentSelect.value = '';
      }
    });
  }

  // Confirmation dialogs (e.g. delete)
  document.querySelectorAll('form[data-confirm]').forEach((form) => {
    form.addEventListener('submit', (e) => {
      if (!window.confirm(form.getAttribute('data-confirm'))) e.preventDefault();
    });
  });

  // Print buttons — print an embedded PDF directly, otherwise print the page
  document.querySelectorAll('[data-print]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const frame = document.getElementById('doc-frame');
      if (frame && frame.contentWindow) {
        try {
          frame.contentWindow.focus();
          frame.contentWindow.print();
          return;
        } catch { /* fall through to window.print */ }
      }
      window.print();
    });
  });

  // Auto-dismiss flash messages
  document.querySelectorAll('.flash').forEach((el) => {
    setTimeout(() => {
      el.style.transition = 'opacity .6s ease';
      el.style.opacity = '0';
      setTimeout(() => el.remove(), 700);
    }, 6000);
  });
});
