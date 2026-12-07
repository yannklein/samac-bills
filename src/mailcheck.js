// Checks the iCloud inbox for bill emails (replaces the n8n IMAP trigger, which never fired):
// Endesa (electricity) and Energía XXI (gas), routed by sender in inbound.handleBillEmail.
// - Looks at recent emails from those senders, read or unread (opening the email on a phone must not hide it).
// - Never changes the mailbox (no "mark as read").
// - Each email is handled once, keyed by its Message-ID (table mail_log). Failed downloads are retried a few
//   times; Yann is notified on the first failure only.
// - Status of the last check is kept for the Admin page; Yann gets a WhatsApp notice when the inbox has
//   been unreachable for several checks in a row.

const MAX_ATTEMPTS = 3;
const ALERT_AFTER_FAILED_CHECKS = 3;

/** Default IMAP reader (iCloud): returns [{ messageId, from, subject, date, html }] for recent emails from `from` (one address or a list). */
export function makeImapFetcher({ host, port, user, password, mailbox, from, days }) {
  return async () => {
    const { ImapFlow } = await import('imapflow');
    const { simpleParser } = await import('mailparser');
    const client = new ImapFlow({ host, port, secure: true, auth: { user, pass: password }, logger: false });
    await client.connect();
    const out = [];
    try {
      const lock = await client.getMailboxLock(mailbox, { readOnly: true });
      try {
        const since = new Date(Date.now() - days * 86400000);
        const senders = [].concat(from).filter(Boolean);
        const query = senders.length > 1 ? { or: senders.map((f) => ({ from: f })), since } : { from: senders[0], since };
        const uids = (await client.search(query, { uid: true })) || [];
        for (const uid of uids) {
          const msg = await client.fetchOne(uid, { source: true, envelope: true }, { uid: true });
          if (!msg?.source) continue;
          const parsed = await simpleParser(msg.source);
          out.push({
            messageId: parsed.messageId || msg.envelope?.messageId || `uid-${uid}`,
            from: parsed.from?.value?.[0]?.address ?? msg.envelope?.from?.[0]?.address ?? '',
            subject: parsed.subject ?? msg.envelope?.subject ?? '',
            date: (parsed.date ?? msg.envelope?.date ?? new Date()).toISOString(),
            html: parsed.html || parsed.textAsHtml || '',
          });
        }
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => {});
    }
    return out;
  };
}

export function makeMailChecker({ db, inbound, sendOutbox, fetchMessages, noticeToYann, markSent = () => {}, log = console }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mail_log (
      message_id TEXT PRIMARY KEY,
      subject TEXT, received_at TEXT,
      action TEXT, bill_id INTEGER, error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const getState = (key) => {
    const row = db.prepare('SELECT value FROM app_state WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : null;
  };
  const setState = (key, value) => db.prepare(`INSERT INTO app_state (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, JSON.stringify(value));

  let running = null;

  async function runCheck() {
    const startedAt = new Date().toISOString();
    const prev = getState('mail.last_check');
    let messages;
    try {
      messages = await fetchMessages();
    } catch (e) {
      const failedChecks = (prev?.ok === false ? prev.failedChecks ?? 1 : 0) + 1;
      const status = { at: startedAt, ok: false, error: e.message, failedChecks, alerted: prev?.alerted ?? false };
      if (failedChecks >= ALERT_AFTER_FAILED_CHECKS && !status.alerted) {
        await sendOutbox(noticeToYann(`Cannot read the iCloud inbox for the bill emails (${failedChecks} checks in a row): ${e.message}`)).catch(() => {});
        status.alerted = true;
      }
      setState('mail.last_check', status);
      log.warn?.(`[mailcheck] inbox check failed: ${e.message}`);
      return status;
    }

    const results = [];
    for (const m of messages) {
      const row = db.prepare('SELECT * FROM mail_log WHERE message_id = ?').get(m.messageId);
      if (row && (row.action !== 'error' || row.attempts >= MAX_ATTEMPTS)) continue; // already handled
      const res = await inbound.handleBillEmail({ from: m.from, html: m.html });
      const attempts = (row?.attempts ?? 0) + 1;
      db.prepare(`INSERT INTO mail_log (message_id, subject, received_at, action, bill_id, error, attempts, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(message_id) DO UPDATE SET action = excluded.action, bill_id = excluded.bill_id, error = excluded.error,
          attempts = excluded.attempts, updated_at = excluded.updated_at`)
        .run(m.messageId, m.subject, m.date, res.action, res.bill_id ?? null, res.error ?? null, attempts);
      // Only the first failure is announced; later retries stay quiet.
      const outbox = res.action === 'error' && attempts > 1 ? [] : res.outbox ?? [];
      if (outbox.length) {
        try {
          await sendOutbox(outbox);
          // Gas bills are split right away: once WhatsApp has them, the bill counts as sent.
          if (res.mark_sent_bill_id) markSent(res.mark_sent_bill_id);
        } catch (e) {
          log.warn?.(`[mailcheck] could not send WhatsApp for ${m.messageId}: ${e.message}`);
        }
      }
      results.push({ subject: m.subject, action: res.action, error: res.error ?? null });
    }

    if (prev?.ok === false && prev.alerted) {
      await sendOutbox(noticeToYann('The iCloud inbox for the bill emails can be read again.')).catch(() => {});
    }
    const status = { at: startedAt, ok: true, seen: messages.length, handled: results };
    setState('mail.last_check', status);
    if (results.length) log.info?.(`[mailcheck] handled ${results.length} email(s): ${results.map((r) => r.action).join(', ')}`);
    return status;
  }

  /** Run a check now (never two at the same time). */
  function checkNow() {
    if (!running) running = runCheck().finally(() => { running = null; });
    return running;
  }

  function start(minutes) {
    const first = setTimeout(() => checkNow().catch((e) => log.error?.(e)), 30_000);
    const every = setInterval(() => checkNow().catch((e) => log.error?.(e)), minutes * 60_000);
    first.unref?.();
    every.unref?.();
    return () => { clearTimeout(first); clearInterval(every); };
  }

  const lastStatus = () => getState('mail.last_check');
  const recent = (n = 10) => db.prepare('SELECT * FROM mail_log ORDER BY received_at DESC LIMIT ?').all(n);

  return { checkNow, start, lastStatus, recent };
}
