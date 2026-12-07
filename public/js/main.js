(() => {
  'use strict';

  // ---- Active nav link
  const path = location.pathname.replace(/\/$/, '') || '/';
  document.querySelectorAll('.site-nav a:not(.btn)').forEach((a) => {
    if (a.getAttribute('href') === path) a.setAttribute('aria-current', 'page');
  });

  // ---- Mobile nav
  const toggle = document.querySelector('.nav-toggle');
  const nav = document.getElementById('site-nav');
  if (toggle && nav) {
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', String(!open));
      nav.classList.toggle('is-open', !open);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && nav.classList.contains('is-open')) {
        toggle.setAttribute('aria-expanded', 'false');
        nav.classList.remove('is-open');
        toggle.focus();
      }
    });
  }

  // ---- Header shadow on scroll
  const header = document.querySelector('.site-header');
  if (header) {
    const onScroll = () => header.classList.toggle('is-scrolled', window.scrollY > 8);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
  }

  // ---- Reveal on scroll
  const reveals = document.querySelectorAll('.reveal');
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-in');
          io.unobserve(entry.target);
        }
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
    reveals.forEach((el) => io.observe(el));
  } else {
    reveals.forEach((el) => el.classList.add('is-in'));
  }

  // ---- Request info form
  const form = document.getElementById('request-form');
  if (!form) return;

  const INTERESTS = {
    massage: { label: 'Interested in Massage Therapy', tone: 'tone-clay' },
    meditation: { label: 'Interested in Meditation', tone: 'tone-dusk' },
    coaching: { label: 'Interested in Somatic Coaching & Education', tone: 'tone-moss' },
  };
  const params = new URLSearchParams(location.search);
  const interest = params.get('interest');
  if (INTERESTS[interest]) {
    form.interest.value = interest;
    const note = document.getElementById('interest-note');
    document.getElementById('interest-label').textContent = INTERESTS[interest].label;
    note.classList.add('is-visible', INTERESTS[interest].tone);
  }
  form.source.value = (params.get('utm_source') || '').slice(0, 80);

  const fields = {
    name: (v) => (v.trim().length >= 2 ? '' : 'Please enter your name.'),
    phone: (v) => {
      const digits = v.replace(/\D/g, '');
      return digits.length >= 7 && digits.length <= 15 ? '' : 'Please enter a valid phone number.';
    },
    email: (v) => (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim()) ? '' : 'Please enter a valid email address.'),
  };

  const setError = (name, msg) => {
    const input = form[name];
    input.closest('.field').classList.toggle('has-error', Boolean(msg));
    input.setAttribute('aria-invalid', msg ? 'true' : 'false');
    document.getElementById(`${name}-error`).textContent = msg;
  };

  // Light US-style formatting, leaves international numbers alone
  form.phone.addEventListener('input', (e) => {
    const v = e.target.value;
    if (v.startsWith('+')) return;
    const d = v.replace(/\D/g, '').slice(0, 10);
    if (d.length < 4) return;
    e.target.value = d.length < 7 ? `(${d.slice(0, 3)}) ${d.slice(3)}` : `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  });

  Object.keys(fields).forEach((name) => {
    form[name].addEventListener('blur', () => {
      if (form[name].value) setError(name, fields[name](form[name].value));
    });
    form[name].addEventListener('input', () => {
      if (form[name].closest('.field').classList.contains('has-error')) setError(name, fields[name](form[name].value));
    });
  });

  const status = document.getElementById('form-status');
  const btn = document.getElementById('submit-btn');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    status.textContent = '';
    let firstBad = null;
    Object.keys(fields).forEach((name) => {
      const msg = fields[name](form[name].value);
      setError(name, msg);
      if (msg && !firstBad) firstBad = form[name];
    });
    if (firstBad) { firstBad.focus(); return; }

    const original = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = 'Sending...';
    try {
      const res = await fetch('/api/request-info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name.value,
          phone: form.phone.value,
          email: form.email.value,
          interest: form.interest.value,
          source: form.source.value,
          website: form.website.value,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.errors) Object.entries(data.errors).forEach(([k, v]) => fields[k] && setError(k, v));
        throw new Error(data.error || 'Something went wrong. Please try again.');
      }
      document.getElementById('success-name').textContent = form.name.value.trim().split(/\s+/)[0];
      if (data.downloadUrl) document.getElementById('download-btn').href = data.downloadUrl;
      document.getElementById('form-view').hidden = true;
      const success = document.getElementById('success-view');
      success.hidden = false;
      success.focus({ preventScroll: true });
      document.getElementById('request').scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (err) {
      status.textContent = err.message;
    } finally {
      btn.disabled = false;
      btn.innerHTML = original;
    }
  });
})();
