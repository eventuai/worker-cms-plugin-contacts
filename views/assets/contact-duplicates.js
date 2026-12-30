// Warns about similar contacts while an email, phone or name is typed in the
// CMS contact editor. The host loads it there once an admin approves it.
(function () {
  'use strict';

  var form = document.querySelector('[data-editor-form]');
  if (!form) return;
  var ADMIN = '/admin/plugins/contacts/contacts';
  var pageId = (location.pathname.match(/^\/admin\/pages\/(\d+)/) || [])[1] || '';
  var timer = 0;
  var request = null;
  var panel = null;

  function clear() {
    clearTimeout(timer);
    if (request) request.abort();
    if (panel) panel.remove();
    request = panel = null;
  }

  function byName(prefix) {
    var input = form.querySelector('input[name^="' + prefix + '|"]');
    return input ? input.value.trim() : '';
  }

  function queryFor(input) {
    var value = input.value.trim();
    if (input.type === 'email') return /.@./.test(value) ? { email: value } : null;
    if (input.type === 'tel') return value.replace(/\D/g, '').length >= 7 ? { phone: value } : null;
    if (/^\.(first|last)_name\|/.test(input.name)) {
      var first = byName('.first_name');
      var last = byName('.last_name');
      return first && last ? { name: first + ' ' + last } : null;
    }
    return input.name === 'name' && value.length > 1 ? { name: value } : null;
  }

  function show(input, duplicates) {
    panel = document.createElement('div');
    panel.setAttribute('role', 'status');
    panel.className = 'mt-2 rounded-lg bg-yellow-50 border border-yellow-200 p-3 text-sm text-yellow-800';
    var heading = document.createElement('p');
    heading.className = 'font-semibold';
    heading.textContent = 'Possible duplicate contacts';
    var list = document.createElement('ul');
    duplicates.forEach(function (contact) {
      var item = document.createElement('li');
      var link = document.createElement('a');
      link.href = ADMIN + '/' + contact.id;
      link.target = '_blank';
      link.rel = 'noopener';
      link.className = 'font-medium text-indigo-600 hover:underline';
      link.textContent = contact.name || 'Contact ' + contact.id;
      item.append(link, [contact.organization, contact.email, contact.phone].filter(Boolean).map(function (text) {
        return ' · ' + text;
      }).join(''));
      list.append(item);
    });
    panel.append(heading, list);
    var label = input.closest('label');
    (label || input).after(panel);
  }

  function check(input, query) {
    request = new AbortController();
    if (pageId) query.exclude = pageId;
    fetch(ADMIN + '/check-duplicate.json?' + new URLSearchParams(query), { signal: request.signal })
      .then(function (response) { return response.ok ? response.json() : { duplicates: [] }; })
      .then(function (result) { if (result.duplicates.length) show(input, result.duplicates); })
      .catch(function () { /* A failed check must never get in the way of editing. */ });
  }

  form.addEventListener('input', function (event) {
    var input = event.target;
    var isName = input.name === 'name' || /^\.(first|last)_name\|/.test(input.name);
    if (!isName && input.type !== 'email' && input.type !== 'tel') return;
    clear();
    var query = queryFor(input);
    if (query) timer = setTimeout(function () { check(input, query); }, 500);
  });
}());
