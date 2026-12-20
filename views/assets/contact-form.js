// Helps fill in the CMS contact editor: builds the page name from the name
// fields, suggests values already in use, and lists the contact's addresses
// under Primary email. The host loads it there once an admin approves it.
(function () {
  'use strict';

  var form = document.querySelector('[data-editor-form]');
  if (!form) return;

  // ── Page name ──────────────────────────────────────────────────────────────
  // Follows first, middle and last name until someone writes a different one.

  var pageName = form.elements.name;
  var slug = form.elements.slug;
  var autoName = fullName();

  function fullName() {
    return ['first_name', 'middle_name', 'last_name'].map(function (key) {
      var input = form.querySelector('input[name^=".' + key + '|"]');
      return input ? input.value.trim() : '';
    }).filter(Boolean).join(' ');
  }

  // The CMS makes the slug from Latin letters and digits only, so a Chinese
  // name would leave a new contact without the slug it needs.
  function fillSlug() {
    if (form.dataset.editorMode === 'new' && pageName.value.trim() && !slug.value) {
      slug.value = 'contact-' + Date.now().toString(36);
    }
  }

  function updateName() {
    var name = fullName();
    if (pageName.value.trim() === autoName) {
      pageName.value = name;
      // Not bubbling: only the CMS slug should react, not the duplicate check.
      pageName.dispatchEvent(new Event('input'));
      fillSlug();
    }
    autoName = name;
  }

  // ── Suggestions ────────────────────────────────────────────────────────────

  var timer = 0;
  var request = null;

  function suggest(input) {
    if (request) request.abort();
    request = new AbortController();
    var query = { field: input.dataset.suggest, lang: (input.name.split('|')[1] || '') };
    if (query.field !== 'source') query.q = input.value.trim();
    fetch('/admin/plugins/contacts/contacts/suggest.json?' + new URLSearchParams(query), { signal: request.signal })
      .then(function (response) { return response.ok ? response.json() : { values: [] }; })
      .then(function (result) {
        input.list.replaceChildren.apply(input.list, result.values.map(function (value) {
          var option = document.createElement('option');
          option.value = value;
          return option;
        }));
      })
      .catch(function () { /* Suggestions are optional; typing still works. */ });
  }

  function isListed(input) {
    return Array.from(input.list.options).some(function (option) { return option.value === input.value; });
  }

  // ── Primary email ──────────────────────────────────────────────────────────
  // The same addresses, in the same order, as src/contact-email.ts.

  var primary = form.querySelector('[data-primary-email]');
  var addresses = [
    [/^\.email\[\d+\]@email$/, 'Personal'],
    [/^\.position\[\d+\]@email$/, 'Work'],
    [/^\.position\[\d+\]@general_email$/, 'General'],
    [/^\.assistant\[\d+\]@email$/, 'Assistant'],
  ];

  function listAddresses() {
    var chosen = primary.value;
    var seen = [];
    var options = [primary.options[0]];
    addresses.forEach(function (source) {
      form.querySelectorAll('input[type="email"]').forEach(function (input) {
        var email = input.value.trim();
        var key = email.toLowerCase();
        // *** stands for an address this user may not see.
        if (!source[0].test(input.name) || !email || email === '***' || seen.includes(key)) return;
        seen.push(key);
        // Keep the stored spelling of the current choice.
        options.push(new Option(email + ' (' + source[1] + ')', key === chosen.trim().toLowerCase() ? chosen : email));
      });
    });
    if (chosen && !seen.includes(chosen.trim().toLowerCase())) {
      options.push(new Option(chosen === '***' ? chosen : chosen + ' (no longer on this contact)', chosen));
    }
    primary.replaceChildren.apply(primary, options);
    primary.value = chosen;
  }

  // ── Events ─────────────────────────────────────────────────────────────────

  form.addEventListener('input', function (event) {
    var input = event.target;
    if (/^\.(first|middle|last)_name\|/.test(input.name)) updateName();
    else if (input === pageName) fillSlug();
    else if (input.type === 'email' && primary) listAddresses();
    else if (input.dataset.suggest && input.dataset.suggest !== 'source') {
      clearTimeout(timer);
      if (input.value.trim().length > 1 && !isListed(input)) timer = setTimeout(function () { suggest(input); }, 250);
    }
  });
  form.addEventListener('focusin', function (event) {
    if (event.target.dataset.suggest === 'source' && !event.target.list.options.length) suggest(event.target);
  });
  if (primary) listAddresses();
}());
