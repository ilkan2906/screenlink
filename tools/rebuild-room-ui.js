'use strict';
const fs = require('node:fs');

const file = 'src/renderer/index.html';
let html = fs.readFileSync(file, 'utf8');

const REACTIONS = ['👍', '😂', '❤️', '😮', '🎉'];

const reactionBar = (id) => `<div class="reactions-bar" id="${id}">
${REACTIONS.map((e) => `              <button class="reaction-btn" data-emoji="${e}">${e}</button>`).join('\n')}
            </div>`;

const shareBlock = `      <!-- идёт демонстрация -->
      <section class="screen" data-screen="share">
        <div class="room" id="share-room">
          <aside class="room-side">
            <div class="room-head">
              <svg class="ic"><use href="#i-monitor" /></svg>
              <span>Комната</span>
            </div>
            <div class="room-code-line">
              <output class="code" id="room-code" style="font-size:15px">····-····</output>
              <span style="flex:1"></span>
              <button class="icon-btn" id="btn-copy-code" title="Скопировать код">
                <svg class="ic"><use href="#i-copy" /></svg>
              </button>
              <button class="icon-btn" id="btn-copy-link" title="Скопировать ссылку-приглашение">
                <svg class="ic"><use href="#i-link" /></svg>
              </button>
              <button class="icon-btn" id="btn-qr" title="QR-код">
                <svg class="ic"><use href="#i-grid" /></svg>
              </button>
            </div>

            <div class="room-side-scroll">
              <div class="room-section-label">Участники <span class="pill" id="viewer-count">0</span></div>
              <ul class="participants" id="participants">
                <li class="empty">В комнате только ты</li>
              </ul>

              <div class="room-section-label">Подключения</div>
              <ul class="viewers" id="viewer-list">
                <li class="empty">Пока никого — отправь код другу</li>
              </ul>

              <div class="room-section-label">Источники <span class="pill" id="source-count">0</span></div>
              <ul class="sources-list" id="source-list"></ul>

              <div class="meters">
                <div class="meter-row">
                  <span class="meter-label">звук</span>
                  <div class="meter"><div class="meter-fill" id="audio-meter"></div></div>
                  <span class="pill" id="audio-state">выкл</span>
                </div>
              </div>

              <div class="row-actions" style="margin-top:12px">
                <button class="btn btn--ghost" id="btn-switch-source">
                  <svg class="ic"><use href="#i-swap" /></svg>Сменить
                </button>
                <button class="btn btn--ghost" id="btn-record">
                  <svg class="ic"><use href="#i-rec" /></svg><span id="record-label">Запись</span>
                </button>
              </div>
            </div>

            <div class="room-userbar">
              <span class="participant-avatar" id="host-avatar">Х</span>
              <span class="room-userbar-name">
                <span id="host-name">Хост</span>
                <small id="host-sub">микрофон выключен</small>
              </span>
              <button class="icon-btn" id="btn-mic" title="Микрофон">
                <svg class="ic"><use href="#i-mic" /></svg>
              </button>
              <button class="icon-btn" id="btn-master-mute" title="Выключить звук">
                <svg class="ic"><use href="#i-mute" /></svg>
              </button>
              <button class="icon-btn" id="btn-stop-share" title="Выйти">
                <svg class="ic"><use href="#i-x" /></svg>
              </button>
            </div>
          </aside>

          <div class="room-main">
            <div class="room-stage">
              <video id="host-preview" autoplay muted playsinline></video>
              <div class="stage-voice" id="stage-voice" hidden>
                <div class="voice-stage-title">Голосовая комната</div>
                <p class="muted" id="stage-voice-note">Друзья могут присоединиться по коду и разговаривать. Экран — когда захочешь.</p>
                <button class="btn btn--discord" id="btn-start-sharing">
                  <svg class="ic"><use href="#i-monitor" /></svg>Показать экран
                </button>
              </div>
              <div class="stage-top">
                <span class="badge badge--live"><span class="dot"></span><span id="stage-status">Демонстрация идёт</span></span>
                <span class="badge" id="rec-badge" hidden><span class="rec-dot"></span><span id="rec-timer">0:00</span></span>
              </div>
              <div class="stage-bottom">
                <span class="badge" id="host-source-name">—</span>
              </div>
            </div>
${reactionBar('reactions-share')}
          </div>

          <aside class="room-chat">
            <div class="room-chat-head">Чат комнаты</div>
            <ul class="chat" id="chat-list"><li class="empty">Сообщений пока нет</li></ul>
            <div class="chat-row">
              <input class="input" id="chat-input" placeholder="Сообщение…" maxlength="400" />
              <button class="btn btn--tiny btn--discord" id="chat-send">Отпр.</button>
            </div>
          </aside>
        </div>
      </section>

      <!-- просмотр -->
`;

const watchBlock = `      <section class="screen" data-screen="watch">
        <div class="join" id="join-box">
          <h2>Подключиться к демонстрации</h2>
          <p class="muted">Введи код из 8 символов или открой ссылку-приглашение</p>
          <div class="join-row">
            <input id="join-code" class="input input--code" autocomplete="off" spellcheck="false" placeholder="ABCD-EFGH" maxlength="9" />
            <button class="btn btn--discord" id="btn-join">Войти</button>
          </div>
          <input id="join-password" class="input" type="password" autocomplete="off" placeholder="Пароль комнаты (если есть)" maxlength="64" />
          <div class="join-status" id="join-status"></div>
          <button class="link-btn" id="btn-back-home">← на главный экран</button>
        </div>

        <div class="room" id="watch-room" hidden>
          <aside class="room-side">
            <div class="room-head">
              <svg class="ic"><use href="#i-eye" /></svg>
              <span>Комната</span>
            </div>
            <div class="room-code-line">
              <output class="code" id="voice-code" style="font-size:15px">····-····</output>
              <span style="flex:1"></span>
              <button class="icon-btn" id="btn-voice-copy" title="Скопировать код">
                <svg class="ic"><use href="#i-copy" /></svg>
              </button>
              <button class="icon-btn" id="btn-voice-link" title="Скопировать ссылку">
                <svg class="ic"><use href="#i-link" /></svg>
              </button>
            </div>

            <div class="room-side-scroll">
              <div class="room-section-label">Участники</div>
              <div class="participants-grid" id="voice-participants"></div>
              <p class="panel-note" id="voice-hint">Хост ещё не включил демонстрацию — общаемся голосом</p>
            </div>

            <div class="room-userbar">
              <span class="participant-avatar" id="watch-avatar">Г</span>
              <span class="room-userbar-name">
                <span id="watch-name">Гость</span>
                <small id="watch-sub">микрофон выключен</small>
              </span>
              <button class="icon-btn" id="btn-mic-watch" title="Микрофон">
                <svg class="ic"><use href="#i-mic" /></svg>
              </button>
              <button class="icon-btn" id="btn-voice-master" title="Выключить звук">
                <svg class="ic"><use href="#i-mute" /></svg>
              </button>
              <button class="icon-btn" id="btn-voice-leave" title="Выйти">
                <svg class="ic"><use href="#i-x" /></svg>
              </button>
            </div>
          </aside>

          <div class="room-main">
            <div class="room-stage">
              <audio id="remote-audio" autoplay></audio>

              <div class="player" id="player" hidden>
                <div class="player-stage mode-single" id="player-stage">
                  <div class="zoom-box" id="zoom-box">
                    <video id="remote-video" autoplay playsinline muted></video>
                  </div>
                  <div class="player-pip" id="player-pip" hidden>
                    <video id="remote-pip" autoplay playsinline muted></video>
                  </div>
                  <div class="player-tiles" id="player-tiles" hidden></div>
                  <div class="control-hint" id="control-hint" hidden></div>
                </div>

                <div class="player-overlay" id="player-overlay">
                  <div class="ov-top">
                    <span class="badge badge--live"><span class="dot"></span><span id="ov-host-name">Хост</span></span>
                    <div class="ov-actions">
                      <button class="btn btn--tiny" id="btn-grid" title="Показать все источники">
                        <svg class="ic"><use href="#i-grid" /></svg>
                      </button>
                      <button class="btn btn--tiny" id="btn-control" title="Удалённое управление">
                        <svg class="ic"><use href="#i-mouse" /></svg>
                      </button>
                      <button class="btn btn--tiny" id="btn-stats-toggle">Статистика</button>
                    </div>
                  </div>

                  <div class="player-chips" id="player-chips"></div>

                  <div class="ov-bottom">
                    <button class="icon-btn" id="btn-mute" title="Звук демонстрации">
                      <svg class="ic"><use href="#i-volume" /></svg>
                    </button>
                    <input type="range" id="vol" min="0" max="100" value="70" class="range" />
                    <span class="ov-spacer"></span>
                    <button class="icon-btn" id="btn-new-demo" title="Ещё одна демонстрация в новом окне">
                      <svg class="ic"><use href="#i-monitor" /></svg>
                    </button>
                    <button class="icon-btn" id="btn-fullscreen" title="На весь экран">
                      <svg class="ic"><use href="#i-full" /></svg>
                    </button>
                    <button class="btn btn--tiny" id="btn-leave">Отключиться</button>
                  </div>
                  <pre class="stats" id="stats-box" hidden></pre>
                </div>

                <div class="player-msg" id="player-msg" hidden></div>
              </div>

              <div class="voice-room" id="voice-room" hidden>
                <div class="voice-stage-title">Демонстрация ещё не началась</div>
                <p class="muted" id="voice-room-note">Общаемся голосом. Хост включит экран — картинка появится сама.</p>
              </div>
            </div>
${reactionBar('reactions-watch')}
          </div>

          <aside class="room-chat">
            <div class="room-chat-head">Чат комнаты</div>
            <ul class="chat" id="chat-list-watch"><li class="empty">Сообщений пока нет</li></ul>
            <div class="chat-row">
              <input class="input" id="chat-input-watch" placeholder="Сообщение…" maxlength="400" />
              <button class="btn btn--tiny btn--discord" id="chat-send-watch">Отпр.</button>
            </div>
          </aside>
        </div>
      </section>
    </main>
`;

const shareStart = html.indexOf('      <!-- идёт демонстрация -->');
const watchStart = html.indexOf('      <section class="screen" data-screen="watch">');
const mainEnd = html.indexOf('    </main>');

if (shareStart < 0 || watchStart < 0 || mainEnd < 0) {
  throw new Error('не нашёл границы секций');
}

html = html.slice(0, shareStart) + shareBlock + watchBlock + html.slice(mainEnd + '    </main>'.length);

fs.writeFileSync(file, html);
console.log('index.html перестроен');
