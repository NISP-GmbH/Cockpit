// Local notes for a meeting: prep before it, notes during it, something to look at after it.
// A meeting note IS a sticky note of the Notes board (notesData) with a `meeting` link
// ({ id, summary, start, end, meetLink, htmlLink }), so it is saved, searched and shown like
// every other note, its [ ] lines are tasks, and it stays on the board after the meeting.
// Nothing goes to Google: the event id is only the link. Instances of a repeating meeting
// have ids of their own, so each one gets its own note.
// Loaded after calendar.js and before renderer.js: renderer globals only inside functions.
const MEET_NOTE_COLOR = '#9cc4ff';

function meetNoteFor(id) {
  if (!id || typeof notesData === 'undefined') return null;
  return notesData.find((n) => n.meeting && n.meeting.id === id) || null;
}
function meetNoteWhen(start) {
  const t = Date.parse(start || '');
  if (!isFinite(t)) return '';
  const d = new Date(t);
  const day = d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  return /T/.test(String(start)) ? day + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : day;
}
function meetNoteTitle(ev) {
  const w = meetNoteWhen(ev.start);
  return '📅 ' + (ev.summary || 'Meeting') + (w ? ' · ' + w : '');
}
function meetNoteLink(ev) {
  return { id: ev.id, summary: ev.summary || 'Meeting', start: ev.start || null, end: ev.end || null, meetLink: ev.meetLink || '', htmlLink: ev.htmlLink || '' };
}
// The note text as shown in the alert / the calendar: plain text, links clickable.
function meetNoteHtml(text) {
  const t = escapeHtml(String(text || '').trim());
  return typeof mailLinkify === 'function' ? mailLinkify(t) : t;
}
// Every place that shows a note follows a change at once.
function meetNoteRepaint(note, removed) {
  if (typeof notesBoardEl !== 'undefined' && notesBoardEl && note) {
    const old = notesBoardEl.querySelector('.note[data-note-id="' + note.id + '"]');
    if (old) old.remove();
    if (!removed) renderNote(note);
  }
  if (typeof calSt !== 'undefined' && calSt.rec) {
    calRender();
    const pop = calSt.rec.paneEl.querySelector('.cal-pop');
    if (pop && !pop.classList.contains('hidden') && note && pop.dataset.id === note.meeting.id) {
      const ev = calFind(note.meeting.id);
      if (ev) calShowPop(ev, calSt.rec.paneEl.querySelector('.cal-ev[data-id="' + CSS.escape(ev.id) + '"], .cal-bar[data-id="' + CSS.escape(ev.id) + '"]'));
    }
  }
  if (typeof calendarTick === 'function') calendarTick();
}
// Save (create / update / remove). An empty text on a new note makes nothing.
function meetNoteSave(ev, text) {
  let n = meetNoteFor(ev.id);
  if (!n) {
    if (!String(text || '').trim()) return null;
    n = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      title: meetNoteTitle(ev),
      text: String(text),
      ...nextNotePos(),
      color: MEET_NOTE_COLOR,
      meeting: meetNoteLink(ev),
    };
    notesData.push(n);
    logEvent('note', { title: noteLabel(n), detail: 'meeting note', ref: { type: 'note', id: n.id } });
  } else {
    n.text = String(text);
    // the event may have moved or been renamed since; the note's own title stays the user's
    n.meeting = { ...n.meeting, ...meetNoteLink(ev) };
  }
  saveNotes();
  meetNoteRepaint(n);
  return n;
}
function meetNoteDelete(id) {
  const n = meetNoteFor(id);
  if (!n) return;
  notesData = notesData.filter((x) => x !== n);
  saveNotes();
  meetNoteRepaint(n, true);
}

// ---- the editor: a small box over everything (the meeting alert included) ----
function meetNoteEdit(ev) {
  if (!ev || !ev.id) return;
  meetNoteClose();
  const n = meetNoteFor(ev.id);
  const dlg = document.createElement('div');
  dlg.id = 'meet-note-dlg';
  const when = meetNoteWhen(ev.start);
  dlg.innerHTML =
    '<div class="mn-box" role="dialog" aria-label="Meeting note">' +
    '<div class="mn-head"><span class="mn-icon">📝</span><div class="mn-what"><div class="mn-sum"></div><div class="mn-when"></div></div></div>' +
    '<textarea class="mn-text" spellcheck="true" placeholder="Prep: what to ask, what to show, who decides…\nNotes during the meeting.\n[ ] a line like this is a task"></textarea>' +
    '<div class="mn-foot"><span class="mn-hint">Only on this computer · on the Notes board · Ctrl+Enter saves</span>' +
    '<span class="mn-btns">' +
    (n ? '<button type="button" class="mn-btn mn-danger" data-mn="del">Delete</button><button type="button" class="mn-btn" data-mn="board">Notes board</button>' : '') +
    '<button type="button" class="mn-btn" data-mn="cancel">Cancel</button><button type="button" class="mn-btn mn-primary" data-mn="save">Save</button></span></div>' +
    '</div>';
  dlg.querySelector('.mn-sum').textContent = ev.summary || 'Meeting';
  dlg.querySelector('.mn-when').textContent = when;
  const ta = dlg.querySelector('.mn-text');
  ta.value = n ? n.text || '' : '';
  const orig = ta.value;
  const save = () => {
    if (ta.value !== orig || !n) meetNoteSave(ev, ta.value);
    meetNoteClose();
  };
  dlg.addEventListener('click', (e) => {
    const b = e.target.closest('[data-mn]');
    if (!b) {
      if (e.target === dlg && ta.value === orig) meetNoteClose(); // the backdrop: only when nothing would be lost
      return;
    }
    const k = b.dataset.mn;
    if (k === 'save') save();
    else if (k === 'cancel') meetNoteClose();
    else if (k === 'board') {
      save();
      meetNoteShowOnBoard(ev.id);
    } else if (k === 'del') {
      if (String(n && n.text || '').trim() && !window.confirm('Delete the note for "' + (ev.summary || 'Meeting') + '"?')) return;
      meetNoteDelete(ev.id);
      meetNoteClose();
    }
  });
  // Keys stay in here: Esc must not also dismiss the meeting alert behind it.
  dlg.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (ta.value === orig || window.confirm('Close without saving the note?')) meetNoteClose();
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      save();
    }
  });
  document.body.appendChild(dlg);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}
function meetNoteClose() {
  const d = document.getElementById('meet-note-dlg');
  if (d) d.remove();
}
function meetNoteShowOnBoard(id) {
  const n = meetNoteFor(id);
  if (!n) return;
  createNotesTab();
  const el = notesBoardEl && notesBoardEl.querySelector('.note[data-note-id="' + n.id + '"]');
  if (el) {
    bringToFront(n, el);
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    el.classList.add('note-due-flash');
    setTimeout(() => el.classList.remove('note-due-flash'), 4000);
  }
}

// ---- the meeting alert: the note of each meeting that is about to start ----
let maNoteKey = null;
function meetNoteAlert(list) {
  const box = document.getElementById('ma-note');
  const btn = document.getElementById('ma-note-btn');
  if (!box || !btn) return;
  const one = list.length === 1 ? list[0] : null;
  btn.classList.toggle('hidden', !one);
  const n = one ? meetNoteFor(one.id) : null;
  btn.textContent = n ? '📝 Edit note' : '📝 Add a note';
  btn._ev = one;
  // repainted only when the text changes: the alert is refreshed every few seconds
  const key = one ? one.id + '\u0000' + (n ? n.text : '') : '';
  if (key === maNoteKey) return;
  maNoteKey = key;
  const text = n ? String(n.text || '').trim() : '';
  box.innerHTML = text ? '<div class="ma-note-h">📝 Your note</div><div class="ma-note-t">' + meetNoteHtml(text) + '</div>' : '';
  box.classList.toggle('hidden', !text);
}
// For the rows of several meetings at once: a short line of the note, or nothing.
function meetNoteRowHtml(e) {
  const n = meetNoteFor(e.id);
  const text = n ? String(n.text || '').trim() : '';
  if (!text) return '<button type="button" class="ma-row-note" title="Add a note to this meeting">📝</button>';
  const first = text.split('\n').find((l) => l.trim()) || '';
  return '<button type="button" class="ma-row-note on" title="' + escapeHtml(text.slice(0, 600)) + '">📝 ' + escapeHtml(first.length > 60 ? first.slice(0, 58) + '…' : first) + '</button>';
}
