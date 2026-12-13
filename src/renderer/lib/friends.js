'use strict';
/**
 * Друзья и личные сообщения.
 * У каждого пользователя есть личный код (profile.friendCode). Личные сообщения
 * идут на «входящий» топик получателя: topic(sha256('screenlink/v1|INBOX<код>')).
 * Содержимое шифруется ключом из кода получателя, так что сервер видит только шифр.
 */
(() => {
  const SL = (window.SL = window.SL || {});

  let inbox = null; // сессия на свой входящий топик
  let inboxCode = '';
  const outbox = new Map(); // friendCode -> { sig, at }
  const unread = new Map(); // friendCode -> count
  let onMessage = () => {};

  const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

  SL.Friends = {
    /** Личный код пользователя (создаётся один раз). */
    async ensureCode() {
      const profile = SL.settings.profile || {};
      if (profile.friendCode) return profile.friendCode;
      let code = '';
      const rnd = crypto.getRandomValues(new Uint8Array(8));
      for (const b of rnd) code += ALPHABET[b % ALPHABET.length];
      await SL.saveSettings({ profile: { ...profile, friendCode: code } });
      return code;
    },

    get code() {
      return (SL.settings.profile && SL.settings.profile.friendCode) || '';
    },

    list() {
      return (SL.settings.friends || []).slice();
    },

    async add(code, nick) {
      const clean = String(code || '').toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 8);
      if (clean.length !== 8) throw new Error('код друга должен быть 8 символов');
      if (clean === this.code) throw new Error('это твой собственный код');
      const friends = this.list();
      if (friends.some((f) => f.code === clean)) return friends;
      friends.push({ code: clean, nick: String(nick || '').trim().slice(0, 24) || 'Друг', addedAt: Date.now() });
      await SL.saveSettings({ friends });
      return friends;
    },

    async remove(code) {
      const friends = this.list().filter((f) => f.code !== code);
      await SL.saveSettings({ friends });
      return friends;
    },

    async rename(code, nick) {
      const friends = this.list().map((f) => (f.code === code ? { ...f, nick: String(nick).slice(0, 24) } : f));
      await SL.saveSettings({ friends });
      return friends;
    },

    /** Запустить приём личных сообщений. */
    async start(handler) {
      onMessage = typeof handler === 'function' ? handler : () => {};
      const code = await this.ensureCode();
      if (inbox && inboxCode === code) return true;
      if (inbox) {
        try {
          inbox.close();
        } catch {
          /* ignore */
        }
        inbox = null;
      }
      inboxCode = code;
      try {
        inbox = await SL.Signal.open({
          code: 'INBOX' + code,
          role: 'viewer',
          password: '',
          onMessage: (msg) => {
            if (!msg || msg.t !== 'dm') return;
            const from = String(msg.fromCode || '').toUpperCase();
            if (!from || from === code) return;
            // Запоминаем, кто писал: если такого друга нет — добавляем.
            const friends = this.list();
            if (!friends.some((f) => f.code === from)) {
              friends.push({ code: from, nick: String(msg.nick || 'Друг').slice(0, 24), addedAt: Date.now() });
              SL.saveSettings({ friends }).catch(() => {});
            }
            unread.set(from, (unread.get(from) || 0) + 1);
            onMessage({ code: from, nick: msg.nick || 'Друг', text: String(msg.text || '').slice(0, 1000), at: msg.at || Date.now() });
          },
        });
        if (SL.log) SL.log('[friends] inbox started', code);
        return true;
      } catch (err) {
        if (SL.log) SL.log('[friends] inbox failed', String((err && err.message) || err));
        return false;
      }
    },

    unread(code) {
      return unread.get(String(code || '').toUpperCase()) || 0;
    },

    clearUnread(code) {
      unread.delete(String(code || '').toUpperCase());
    },

    /** Отправить личное сообщение другу. */
    async send(friendCode, text) {
      const clean = String(text || '').slice(0, 1000);
      const code = String(friendCode || '').toUpperCase();
      if (!clean || !code) return false;
      let entry = outbox.get(code);
      const now = Date.now();
      if (!entry || now - entry.at > 60000) {
        if (entry && entry.sig) {
          try {
            entry.sig.close();
          } catch {
            /* ignore */
          }
        }
        const sig = await SL.Signal.open({ code: 'INBOX' + code, role: 'viewer', password: '' });
        entry = { sig, at: now };
        outbox.set(code, entry);
      }
      entry.at = now;
      await entry.sig.send({
        t: 'dm',
        text: clean,
        nick: SL.displayName(),
        fromCode: this.code,
        at: now,
      });
      return true;
    },

    /** История личной переписки (локально, до 500 сообщений на друга). */
    history(code) {
      const key = 'screenlink.dm.v1.' + String(code || '').toUpperCase();
      try {
        return JSON.parse(localStorage.getItem(key) || '[]');
      } catch {
        return [];
      }
    },

    pushHistory(code, entry) {
      const key = 'screenlink.dm.v1.' + String(code || '').toUpperCase();
      const list = this.history(code);
      list.push(entry);
      while (list.length > 500) list.shift();
      try {
        localStorage.setItem(key, JSON.stringify(list));
      } catch {
        /* ignore */
      }
      return list;
    },
  };
})();
