// Results Portal — client-side enhancements (progressive enhancement only:
// every form still works with JavaScript disabled).

(function () {
  'use strict';

  var MAX_FILE_BYTES = 10 * 1024 * 1024;
  var ALLOWED_EXTS = ['.pdf', '.doc', '.docx'];
  var MAX_CSV_BYTES = 2 * 1024 * 1024;
  var MAX_ZIP_BYTES = 50 * 1024 * 1024;

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function readJsonScript(id) {
    var el = document.getElementById(id);
    if (!el) return null;
    try { return JSON.parse(el.textContent); } catch { return null; }
  }

  // ---------------------------------------------------------------- register
  function initRoleToggle() {
    var roleInputs = $all('input[name="role"]');
    var regField = $('.reg-field');
    if (!roleInputs.length || !regField) return;
    var sync = function () {
      var selected = $('input[name="role"]:checked');
      var isStudent = selected && selected.value === 'student';
      regField.classList.toggle('hidden', !isStudent);
      regField.querySelector('input').required = isStudent;
    };
    roleInputs.forEach(function (r) { r.addEventListener('change', sync); });
    sync();
  }

  // --------------------------------------------------------------- combobox
  // Accessible autocomplete layered on top of a native <select> (kept in the
  // DOM as the source of truth and no-JS fallback).
  function initComboboxes() {
    $all('select[data-combobox]').forEach(function (select) {
      if (select.dataset.comboboxReady) return;
      select.dataset.comboboxReady = '1';

      var wrapper = document.createElement('div');
      wrapper.className = 'combobox';
      var input = document.createElement('input');
      input.type = 'text';
      input.autocomplete = 'off';
      input.setAttribute('role', 'combobox');
      input.setAttribute('aria-expanded', 'false');
      input.setAttribute('aria-autocomplete', 'list');
      var listId = 'combobox-list-' + Math.random().toString(36).slice(2, 8);
      input.setAttribute('aria-controls', listId);
      input.setAttribute('aria-label', select.getAttribute('aria-label') ||
        (select.previousElementSibling && select.previousElementSibling.textContent) || 'Search');
      var placeholder = select.dataset.comboboxPlaceholder || 'Type to search…';

      var list = document.createElement('ul');
      list.className = 'combobox-list';
      list.id = listId;
      list.setAttribute('role', 'listbox');
      list.hidden = true;

      select.parentNode.insertBefore(wrapper, select);
      wrapper.appendChild(input);
      wrapper.appendChild(list);
      select.classList.add('visually-hidden');

      var options = Array.prototype.slice.call(select.options)
        .filter(function (opt) { return opt.value !== ''; })
        .map(function (opt) {
          return { value: opt.value, label: opt.textContent.replace(/\s+/g, ' ').trim(), el: opt };
        });

      var activeIndex = -1;
      var visible = [];

      function labelFor(item) { return item.label; }

      function render(query) {
        list.innerHTML = '';
        visible = options.filter(function (item) {
          return !query || labelFor(item).toLowerCase().indexOf(query) !== -1;
        });
        if (!options.length) {
          var li = document.createElement('li');
          li.className = 'combobox-empty';
          li.textContent = 'No options available';
          list.appendChild(li);
          return;
        }
        if (!visible.length) {
          var li2 = document.createElement('li');
          li2.className = 'combobox-empty';
          li2.textContent = 'No matches for “' + query + '”';
          list.appendChild(li2);
          return;
        }
        visible.forEach(function (item, i) {
          var li = document.createElement('li');
          li.id = listId + '-opt-' + i;
          li.setAttribute('role', 'option');
          li.setAttribute('aria-selected', 'false');
          li.textContent = labelFor(item);
          li.addEventListener('mousedown', function (e) { e.preventDefault(); choose(item); });
          list.appendChild(li);
        });
      }

      function open() {
        render(input.value.trim().toLowerCase());
        list.hidden = false;
        input.setAttribute('aria-expanded', 'true');
        activeIndex = -1;
      }
      function close() {
        list.hidden = true;
        input.setAttribute('aria-expanded', 'false');
        input.removeAttribute('aria-activedescendant');
      }
      function highlight(index) {
        var items = $all('li[role="option"]', list);
        items.forEach(function (li, i) {
          li.classList.toggle('active', i === index);
          li.setAttribute('aria-selected', i === index ? 'true' : 'false');
        });
        activeIndex = index;
        if (items[index]) {
          input.setAttribute('aria-activedescendant', items[index].id);
          items[index].scrollIntoView({ block: 'nearest' });
        }
      }
      function choose(item) {
        select.value = item.value;
        input.value = labelFor(item);
        close();
        select.dispatchEvent(new Event('change', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
      function syncFromSelect() {
        var current = select.value;
        var item = options.find(function (o) { return o.value === current; });
        input.value = item ? labelFor(item) : '';
      }

      input.addEventListener('focus', open);
      input.addEventListener('input', function () {
        select.value = '';
        open();
      });
      input.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (list.hidden) open();
          else highlight(Math.min(activeIndex + 1, visible.length - 1));
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (!list.hidden) highlight(Math.max(activeIndex - 1, 0));
        } else if (e.key === 'Enter') {
          if (!list.hidden && activeIndex >= 0 && visible[activeIndex]) {
            e.preventDefault();
            choose(visible[activeIndex]);
          }
        } else if (e.key === 'Escape') {
          close();
        } else if (e.key === 'Home' && !list.hidden) {
          e.preventDefault();
          highlight(0);
        } else if (e.key === 'End' && !list.hidden) {
          e.preventDefault();
          highlight(visible.length - 1);
        }
      });
      input.addEventListener('blur', function () {
        setTimeout(function () {
          if (!select.value && input.value !== '') input.value = '';
          if (!select.value && input.value === '') input.placeholder = placeholder;
          close();
        }, 120);
      });
      input.placeholder = placeholder;
      syncFromSelect();

      // keep combobox text in sync if the select changes elsewhere
      select.addEventListener('change', syncFromSelect);
    });
  }

  // ----------------------------------------------------------- grade preview
  function initGradePreview() {
    var scale = readJsonScript('grade-scale-data');
    var marksInput = $('#marks');
    var gradeInput = $('#grade');
    var preview = $('#grade-preview');
    if (!scale || !marksInput || !preview) return;

    function gradeFor(value) {
      var marks = parseFloat(value);
      if (!Number.isFinite(marks) || marks < 0 || marks > 100) return null;
      for (var i = 0; i < scale.length; i++) {
        if (marks >= scale[i].min && marks <= scale[i].max) return scale[i].grade;
      }
      return null;
    }
    function update() {
      var manual = gradeInput && gradeInput.value.trim() !== '';
      if (marksInput.value === '') {
        preview.textContent = '';
        return;
      }
      var auto = gradeFor(marksInput.value);
      if (manual) {
        preview.textContent = 'Grade will be taken from the Grade field.';
      } else if (auto) {
        preview.textContent = 'Auto-calculated grade: ' + auto;
      } else {
        preview.textContent = '';
      }
    }
    marksInput.addEventListener('input', update);
    if (gradeInput) gradeInput.addEventListener('input', update);
    update();
  }

  // --------------------------------------------------- upload enhance + guard
  function initUploadEnhance() {
    $all('form[data-upload-enhance]').forEach(function (form) {
      var fileInput = $('input[type="file"][data-file-validate]', form);
      var progressWrap = $('#upload-progress');
      var progressBar = $('#upload-progress-bar');
      var statusLine = $('#upload-status');
      var submitBtn = $('#upload-submit');
      var submitting = false;

      function fileError() {
        if (!fileInput || !fileInput.files.length) return null;
        var file = fileInput.files[0];
        var name = file.name.toLowerCase();
        var extOk = ALLOWED_EXTS.some(function (ext) { return name.endsWith(ext); });
        if (!extOk) return 'Only .pdf, .doc or .docx files are allowed.';
        if (file.size > MAX_FILE_BYTES) return 'File is too large (max 10 MB).';
        return null;
      }

      if (fileInput) {
        fileInput.addEventListener('change', function () {
          var err = fileError();
          if (err) {
            fileInput.value = '';
            window.alert(err);
          }
        });
      }

      async function overwriteConfirmed() {
        var existsUri = '/lecturer/results/exists';
        var studentId = form.elements.student_id && form.elements.student_id.value;
        var subjectId = form.elements.subject_id && form.elements.subject_id.value;
        var yearInput = form.elements.academic_year;
        var year = yearInput ? yearInput.value.trim() : '';
        var semester = form.elements.semester && form.elements.semester.value;
        // The edit page keeps the same student/semester; the endpoint needs all
        // four fields, so skip the check when any is missing.
        if (!studentId || !subjectId || !year || !semester) return true;
        try {
          var res = await fetch(existsUri + '?student_id=' + encodeURIComponent(studentId) +
            '&subject_id=' + encodeURIComponent(subjectId) +
            '&academic_year=' + encodeURIComponent(year) +
            '&semester=' + encodeURIComponent(semester));
          if (!res.ok) return true; // never block on checker failure
          var data = await res.json();
          if (!data.exists) return true;
          var ex = data.existing;
          var msg = 'A result already exists for ' + ex.reg_number + ' — ' + ex.subject_code +
            ', ' + semester + ' ' + year + '\n\n' +
            'Current values: marks ' + (ex.marks != null ? ex.marks : '—') +
            ', grade ' + (ex.grade || '—') + ', status ' + ex.status +
            ' (last updated ' + new Date(ex.updated_at).toLocaleString() + ')\n\n' +
            'Uploading will replace the existing marks/document. Continue?';
          return window.confirm(msg);
        } catch {
          return true;
        }
      }

      form.addEventListener('submit', function (e) {
        if (submitting) { e.preventDefault(); return; }
        var err = fileError();
        if (err) {
          e.preventDefault();
          window.alert(err);
          return;
        }
        e.preventDefault();
        overwriteConfirmed().then(function (ok) {
          if (!ok) return;
          if (!window.FormData || !window.XMLHttpRequest || !fileInput || !fileInput.files.length) {
            submitting = true;
            form.submit(); // graceful fallback
            return;
          }
          var xhr = new XMLHttpRequest();
          var fd = new FormData(form);
          submitting = true;
          if (submitBtn) submitBtn.disabled = true;
          if (progressWrap) progressWrap.classList.remove('hidden');
          if (statusLine) { statusLine.textContent = 'Uploading…'; statusLine.classList.remove('hidden'); }
          xhr.upload.addEventListener('progress', function (ev) {
            if (ev.lengthComputable) {
              var pct = Math.round((ev.loaded / ev.total) * 100);
              if (progressBar) {
                progressBar.style.width = pct + '%';
                progressWrap.setAttribute('aria-valuenow', pct);
              }
              if (statusLine && pct >= 100) statusLine.textContent = 'Processing…';
            }
          });
          xhr.addEventListener('load', function () {
            // The server always responds with a redirect back to the page,
            // surfacing the result as a flash message.
            window.location.assign(xhr.responseURL || '/lecturer');
          });
          xhr.addEventListener('error', function () {
            if (statusLine) statusLine.textContent = 'Upload failed — please try again.';
            if (submitBtn) submitBtn.disabled = false;
            submitting = false;
            if (progressWrap) progressWrap.classList.add('hidden');
          });
          xhr.open('POST', form.getAttribute('action'));
          xhr.send(fd);
        });
      });
    });
  }

  // -------------------------------------------------------- discrepancy modal
  function initDiscrepancyDialog() {
    var dialog = $('#discrepancy-dialog');
    if (!dialog) return;
    var form = $('#discrepancy-form');
    var target = $('#discrepancy-target');
    $all('.report-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        form.setAttribute('action', '/student/results/' + btn.dataset.reportResult + '/discrepancy');
        if (target) target.textContent = 'Result: ' + btn.dataset.reportLabel;
        $('#discrepancy-message').value = '';
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
      });
    });
    $all('[data-close-dialog]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (typeof dialog.close === 'function') dialog.close();
        else dialog.removeAttribute('open');
      });
    });
  }

  // ------------------------------------------------------------- bulk upload
  function initBulkUpload() {
    var form = $('#bulk-form');
    if (!form) return;
    var config = readJsonScript('bulk-config') || {};
    var csvInput = $('#bulk-csv');
    var zipInput = $('#bulk-zip');
    var statusLine = $('#bulk-status');
    var previewSection = $('#preview-section');
    var previewBody = $('#preview-body');
    var summaryBox = $('#bulk-summary');
    var overwriteNote = $('#overwrite-note');
    var publishBox = $('#bulk-publish');
    var resultSection = $('#result-section');
    var resultBox = $('#bulk-result');

    function setStatus(text, isError) {
      statusLine.textContent = text;
      statusLine.classList.remove('hidden');
      statusLine.classList.toggle('error-text', Boolean(isError));
    }

    function validateFiles() {
      var csv = csvInput.files[0];
      if (!csv) return 'Please choose a CSV file.';
      if (!csv.name.toLowerCase().endsWith('.csv')) return 'The first file must be a .csv.';
      if (csv.size > MAX_CSV_BYTES) return 'CSV is too large (max 2 MB).';
      if (zipInput.files.length) {
        var zip = zipInput.files[0];
        if (!zip.name.toLowerCase().endsWith('.zip')) return 'The second file must be a .zip.';
        if (zip.size > MAX_ZIP_BYTES) return 'ZIP is too large (max 50 MB).';
      }
      return null;
    }

    function buildFormData() {
      var fd = new FormData();
      fd.append('csv', csvInput.files[0]);
      if (zipInput.files.length) fd.append('zip', zipInput.files[0]);
      return fd;
    }

    function post(url, fd) {
      setStatus('Working…');
      return fetch(url, { method: 'POST', body: fd })
        .then(function (res) {
          return res.json().catch(function () {
            throw new Error('Unexpected server response (' + res.status + ').');
          }).then(function (data) {
            if (!res.ok) throw new Error(data.error || 'Request failed.');
            return data;
          });
        })
        .finally(function () { setStatus(''); });
    }

    function esc(text) {
      var div = document.createElement('div');
      div.textContent = text == null ? '' : String(text);
      return div.innerHTML;
    }

    function renderPreview(data) {
      previewSection.classList.remove('hidden');
      var s = data.summary;
      summaryBox.innerHTML =
        '<span class="chip">' + s.total + ' row(s)</span>' +
        '<span class="chip ok">' + s.valid + ' valid</span>' +
        '<span class="chip warn">' + s.overwrites + ' overwrite(s)</span>' +
        '<span class="chip bad">' + s.invalid + ' invalid</span>' +
        '<span class="chip">' + s.docsFound + ' document(s) matched</span>' +
        '<span class="chip">' + s.docsMissing + ' without document</span>';

      previewBody.innerHTML = data.rows.map(function (row) {
        if (row.errorRow) {
          return '<tr class="row-error"><td colspan="10">' + esc(row.errorRow) + '</td></tr>';
        }
        var outcome = row.errors.length
          ? '<span class="badge status-draft">Invalid</span> ' + row.errors.map(esc).join('; ')
          : (row.overwrite ? '<span class="badge status-draft">Overwrites existing</span>' : '<span class="badge report-resolved">New</span>');
        return '<tr class="' + (row.errors.length ? 'row-error' : 'row-ok') + '">' +
          '<td>' + esc(row.line) + '</td>' +
          '<td>' + esc(row.reg_no) + '</td>' +
          '<td>' + (row.student ? esc(row.student) : '<span class="muted">—</span>') + '</td>' +
          '<td>' + esc(row.subject_code) + (row.subject ? ' — ' + esc(row.subject) : '') + '</td>' +
          '<td>' + esc(row.academic_year) + '</td>' +
          '<td>' + esc(row.semester) + '</td>' +
          '<td>' + esc(row.marks === '' ? '—' : row.marks) + '</td>' +
          '<td>' + esc(row.grade || '—') + '</td>' +
          '<td>' + (row.doc ? esc(row.doc) : '<span class="muted">none</span>') + '</td>' +
          '<td class="outcome-cell">' + outcome + '</td>' +
          '</tr>';
      }).join('');

      if (s.overwrites > 0) {
        overwriteNote.textContent = s.overwrites + ' row(s) will overwrite existing results — their marks/documents are replaced on commit.';
        overwriteNote.classList.add('warn-text');
      } else {
        overwriteNote.textContent = '';
      }
      previewSection.scrollIntoView({ behavior: 'smooth' });
    }

    $('#bulk-preview-btn').addEventListener('click', function () {
      var err = validateFiles();
      if (err) return setStatus(err, true);
      resultSection.classList.add('hidden');
      post('/lecturer/bulk/preview', buildFormData())
        .then(renderPreview)
        .catch(function (e) { setStatus(e.message, true); });
    });

    $('#bulk-commit-btn').addEventListener('click', function () {
      var err = validateFiles();
      if (err) return setStatus(err, true);
      var fd = buildFormData();
      fd.append('publish', publishBox.checked ? '1' : '0');
      setStatus('Committing import…');
      post('/lecturer/bulk/commit', fd).then(function (data) {
        previewSection.classList.add('hidden');
        resultSection.classList.remove('hidden');
        resultBox.innerHTML =
          '<p><strong>' + data.created + '</strong> result(s) created, <strong>' + data.overwritten +
          '</strong> overwritten, <strong>' + data.skipped + '</strong> invalid row(s) skipped. Status: <strong>' +
          (data.publish ? 'Published' : 'Draft') + '</strong>.</p>' +
          '<p class="muted small">' + data.committed.map(esc).join(' · ') + '</p>';
        resultSection.scrollIntoView({ behavior: 'smooth' });
      }).catch(function (e) {
        setStatus(e.message, true);
      });
    });

    $('#bulk-reset-btn').addEventListener('click', function () {
      form.reset();
      previewSection.classList.add('hidden');
      resultSection.classList.add('hidden');
      publishBox.checked = false;
      setStatus('');
    });
  }

  // ------------------------------------------------------------------ shared
  function initConfirms() {
    $all('form[data-confirm]').forEach(function (form) {
      form.addEventListener('submit', function (e) {
        if (!window.confirm(form.getAttribute('data-confirm'))) e.preventDefault();
      });
    });
  }

  function initPrintButtons() {
    $all('[data-print]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var frame = document.getElementById('doc-frame');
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
  }

  function initFlashDismiss() {
    $all('.flash').forEach(function (el) {
      setTimeout(function () {
        el.style.transition = 'opacity .6s ease';
        el.style.opacity = '0';
        setTimeout(function () { el.remove(); }, 700);
      }, 6000);
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    initRoleToggle();
    initComboboxes();
    initGradePreview();
    initUploadEnhance();
    initDiscrepancyDialog();
    initBulkUpload();
    initConfirms();
    initPrintButtons();
    initFlashDismiss();
  });
})();
