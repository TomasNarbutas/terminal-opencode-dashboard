import { StringDecoder } from 'node:string_decoder';
import { cellWidth, displayWidth } from './terminal-cells.mjs';
const ESC = '\x1b';

// A deliberately small terminal adapter: callers keep ownership of the
// dashboard's content and pass complete, newline-free logical lines.
export function createTerminalView({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  onAction = () => {},
  onVisible = () => {},
  legend = true,
} = {}) {
  const stdoutTTY = Boolean(output.isTTY);
  const plainOutput = !stdoutTTY || env.TERM === 'dumb';
  const interactive = Boolean(input.isTTY && stdoutTTY && !plainOutput);
  let lines = [], headerCount = 1, offset = null, closed = false, previous;
  let rowRanges = [];
  let items = [], selectedId = null, renaming = false, renameValue = '', editId = null;
  let preserveSlot = null;
  let movingId = null;
  let armed = null;
  let pendingAction = null;
  let favoriteFlash = null;
  let favoriteFlashTimer;
  let favoriteAnchor = null;
  function clearFavoriteFlash() {
    clearTimeout(favoriteFlashTimer);
    favoriteFlashTimer = undefined;
    favoriteFlash = null;
  }
  const repeatGap = 120;
  function disarm() {
    if (!armed) return;
    clearTimeout(armed.expiry);
    clearTimeout(armed.confirm);
    armed = null;
  }
  function requestHide(now, type = 'hide') {
    if (pendingAction?.id === selectedId) return;
    if (armed?.phase === 'accepted') disarm();
    const item = items.find(row => row.id === selectedId);
    if (!focused || !item || item.header) return;
    if (armed && (armed.id !== selectedId || armed.type !== type || now >= armed.deadline)) disarm();
    if (!armed) {
      armed = { id: selectedId, type, last: now, deadline: now + 2000 };
      armed.expiry = setTimeout(() => {
        // A second press just before expiry still qualifies; only its
        // trailing repeat check may run past the highlight deadline.
        if (armed.confirm) armed.expired = true;
        else disarm();
        draw();
      }, 2000);
      return draw();
    }
    // Raw TTY input has no key-up events. Require quiet on both sides
    // of the second press, including after the OS's initial repeat delay.
    const gap = now - armed.last;
    armed.last = now;
    clearTimeout(armed.confirm);
    armed.confirm = undefined;
    if (gap < repeatGap) return;
    const target = armed;
    armed.confirm = setTimeout(() => {
      if (armed !== target || selectedId !== target.id) return;
      disarm();
      if (type === 'compact' || type === 'fork') pendingAction = { type, id: target.id };
      const result = onAction({ type, id: target.id });
      Promise.resolve(result).then(accepted => {
        if ((type === 'compact' || type === 'fork') && pendingAction?.id === target.id && pendingAction.type === type) pendingAction = null;
        if (closed || selectedId !== target.id || armed || (type !== 'compact' && type !== 'fork') || accepted !== true) return;
        const flash = { id: target.id, type, phase: 'accepted' };
        armed = flash;
        flash.expiry = setTimeout(() => { if (armed === flash) disarm(); draw(); }, 1000);
        draw();
      }).catch(() => { if (pendingAction?.id === target.id) pendingAction = null; });
      draw();
    }, repeatGap);
  }
  const decoder = new StringDecoder('utf8');
  let pending = '', pasting = false;
  let terminalBackground = null;
  let focused = true;
  let legendVisible = Boolean(legend);
  let footerCacheKey, footerCache = [];
  let escapeTimer;
  let wasRaw = false;
  const write = text => output.write(text);

  function dimensions() {
    // PTYs may report zero before they have been sized; don't impose a
    // surprising viewport in that case (useful for fixtures and early startup).
    return {
      columns: output.columns > 0 ? output.columns : 100,
      rows: output.rows > 0 ? output.rows : 30,
    };
  }
  function pageSize() {
    const { columns, rows } = dimensions();
    const topRows = interactive ? (rows <= 2 ? 0 : 2) : headerCount;
    return Math.max(1, rows - topRows - (interactive ? legendRows(columns, rows).length : 0));
  }
  function legendRows(columns, rows) {
    const cacheKey = `${columns}:${rows}:${legendVisible}:${interactive}`;
    if (cacheKey === footerCacheKey) return footerCache;
    footerCacheKey = cacheKey;
    if (!interactive || !legendVisible || rows < 6) return (footerCache = []);
    const entries = [
      ['NAV', '↑/↓ select'], ['PgUp/PgDn page'], ['Enter acknowledge'],
      ['SESSION', 'f/F favorite'], ['r/R/Ctrl+→ rename'], ['b grab/drop; ↑/↓ move'],
      ['SAFETY', 'd/D twice hide'], ['Ctrl+D twice delete globally'],
      ['→ twice compact', '← twice fork'], ['Ctrl+R reset'], ['Ctrl+X acknowledge'], ['Esc cancel'],
      ['Ctrl+C quit'], ['q quit'], ['? toggle'],
    ];
    const plainEntries = entries.map(entry => entry.length === 1 ? entry[0] : `${entry[0]}  ${entry[1]}`);
    if (plainEntries.some(entry => displayWidth(entry) > columns - 1)) {
      const fallbacks = ['↑/↓ select  ? legend  q quit', '? legend  q quit', '?  q', ''];
      const fallback = fallbacks.find(entry => displayWidth(entry) <= columns - 1) ?? '';
      return (footerCache = fallback ? [fallback] : []);
    }
    const output = [];
    let line = '', used = 0;
    for (let i = 0; i < plainEntries.length; i++) {
      let entry = plainEntries[i];
      let width = displayWidth(entry);
      const gap = line ? 2 : 0;
      if (line && used + gap + width > columns - 1) {
        output.push(line);
        line = ''; used = 0;
      }
      if (line) { line += '  '; used += 2; }
      const keyEnd = entry.indexOf(' ') < 0 ? entry.length : entry.indexOf(' ');
      const styled = env.NO_COLOR === undefined
        ? `${ESC}[1m${entry.slice(0, keyEnd)}${ESC}[22m${entry.slice(keyEnd)}`
        : entry;
      line += styled;
      used += width;
    }
    if (line) output.push(line);
    if (output.length > Math.floor(rows / 2)) {
      const fallbacks = ['↑/↓ select  ? legend  q quit', '? legend  q quit', '?  q', ''];
      const fallback = fallbacks.find(entry => displayWidth(entry) <= columns - 1) ?? '';
      return (footerCache = fallback ? [fallback] : []);
    }
    return (footerCache = output);
  }
  function keepSelectedVisible() {
    const index = items.findIndex(item => item.id === selectedId);
    const range = rowRanges[index];
    if (!range) return;
    const page = pageSize();
    const total = rowRanges.at(-1)?.end ?? 0;
    const max = Math.max(0, total - page);
    offset = Math.max(0, Math.min(max, offset ?? 0));
    if (range.end - range.start > page) {
      offset = Math.max(range.start, Math.min(range.end - page, offset));
      return;
    }
    if (range.start < offset) offset = range.start;
    if (range.end > offset + page) offset = range.end - page;
    offset = Math.max(0, Math.min(max, offset));
    if (range.start === offset && index > 0 && items[index].header !== true &&
        items[index - 1]?.header === true && range.end - rowRanges[index - 1].start <= page) {
      offset = rowRanges[index - 1].start;
    }
  }
  // Avoid wrapping by clipping to terminal columns.
  function fit(line, columns) {
    let result = '', used = 0;
    for (const token of line.match(/\x1b\[[0-?]*[ -/]*[@-~]|./gu) ?? []) {
      if (token.startsWith(ESC)) {
        result += token;
        continue;
      }
      const char = token;
      const width = cellWidth(char);
      if (used + width > columns) break;
      result += char;
      used += width;
    }
    return { text: result, width: used };
  }
  function clip(line, columns) {
    return fit(line, columns).text + (line.includes(ESC) ? `${ESC}[0m` : '');
  }
  function selectedLine(line, columns) {
    if (env.NO_COLOR !== undefined) {
      const fitted = fit(line, Math.max(0, columns - 1));
      return `${ESC}[4m${fitted.text}${ESC}[24m${' '.repeat(Math.max(0, columns - 1 - fitted.width))}${ESC}[K`;
    }
    const base = terminalBackground ?? [40, 50, 60];
    const dark = favoriteFlash === selectedId;
    const background = armed && !armed.expired
      ? armed.type === 'hide' ? `${ESC}[48;2;255;220;230m${ESC}[38;2;35;25;30m`
        : (armed.type === 'compact' || armed.type === 'fork') ? (armed.phase === 'accepted'
          ? `${ESC}[48;2;205;185;245m${ESC}[38;2;25;20;35m`
          : `${ESC}[48;2;45;85;150m${ESC}[38;2;255;255;255m`)
          : `${ESC}[48;2;210;100;100m${ESC}[38;2;255;255;255m`
      : dark ? `${ESC}[48;2;${base.map(value => Math.round(value * 0.8)).join(';')}m`
        : terminalBackground ? `${ESC}[48;2;${terminalBackground.join(';')}m` : `${ESC}[48;5;236m`;
    const fitted = fit(line, Math.max(0, columns - 1));
    const styled = armed && !armed.expired
      ? fitted.text.replace(/\x1b\[[0-?]*[ -/]*m/g, `${ESC}[0m${background}`)
      : fitted.text.replace(/\x1b\[0m/g, `${ESC}[0m${background}`);
    return `${background}${styled}${' '.repeat(Math.max(0, columns - 1 - fitted.width))}${ESC}[K${ESC}[0m`;
  }
  function grabbedLine(line, columns) {
    const background = `${ESC}[48;2;255;232;210m${ESC}[38;2;74;48;32m`;
    const fitted = fit(line, Math.max(0, columns - 1));
    const styled = fitted.text.replace(/\x1b\[[0-?]*[ -/]*m/g, `${ESC}[0m${background}`);
    return `${background}${styled}${' '.repeat(Math.max(0, columns - 1 - fitted.width))}${ESC}[K${ESC}[0m`;
  }
  function draw() {
    if (closed) return;
    if (plainOutput) {
      const frame = `${lines.join('\n')}\n`;
      if (frame !== previous) write(frame);
      previous = frame;
      return;
    }
    const { columns, rows } = dimensions();
    const hasDimensions = output.columns > 0 && output.rows > 0;
    const cap = stdoutTTY && hasDimensions;
    if (!interactive && !cap) {
      const frame = `${lines.join('\n')}\n`;
      if (frame !== previous) write(`${ESC}[H${ESC}[2J${frame}`);
      previous = frame;
      return;
    }
    const top = interactive
      ? rows <= 2 ? [] : lines.slice(0, Math.min(2, headerCount))
      : lines.slice(0, headerCount);
    if (armed?.type === 'delete' && armed.id === selectedId) {
      top[1] = 'DELETE GLOBALLY: session + children — press Ctrl+D again; irreversible.';
    } else if (armed?.type === 'hide' && armed.id === selectedId && env.NO_COLOR !== undefined) {
      top[1] = 'Hide session? Press d again to confirm; Esc cancels.';
    }
    if (interactive && rows > 2) while (top.length < 2) top.push('');
    const compactFallback = (armed?.type === 'compact' || armed?.type === 'fork') && armed.phase !== 'accepted' && columns < 24;
    if (compactFallback) top[1] = `${armed.type === 'fork' ? 'Fork' : 'Compact'} selected session — press ${armed.type === 'fork' ? '←' : '→'} again; Esc cancels.`;
    const body = [];
    rowRanges = [];
    let physical = 0;
    for (let logical = 0; logical < lines.length - headerCount; logical++) {
      const line = lines[headerCount + logical];
      const item = items[logical];
      const start = physical;
      const selected = focused && item?.id === selectedId;
      if (!item) body.push(clip(`  ${line}`, columns));
      else if (item.header && item.id === movingId) {
        const grabbed = `  ${env.NO_COLOR === undefined ? '' : '[moving] '}${item.title}`;
        body.push(env.NO_COLOR === undefined ? grabbedLine(grabbed, columns) : clip(grabbed, columns));
      } else if (item.layout && !item.header && !(renaming && item.id === editId)) {
        const layout = item.layout;
        const grabbed = item.id === movingId;
        const marker = '  ';
        const compacting = selected && (armed?.type === 'compact' || armed?.type === 'fork') && armed.phase !== 'accepted';
        const actionLabel = compacting && !compactFallback ? `${armed.type === 'fork' ? 'Fork' : 'Compact'} ` : '';
        const fullPrefix = `${marker}${layout.indent}${actionLabel}${item.id === movingId && env.NO_COLOR !== undefined ? '[moving] ' : ''}${layout.prefix}`;
        const usable = Math.max(1, columns - 1);
        const count = String(layout.count);
        const countWidth = layout.countWidth ?? displayWidth(count);
        const candidates = [
          fullPrefix,
          `${actionLabel}${layout.prefix}`,
          '',
        ];
        let prefix = candidates.find(candidate =>
          usable - displayWidth(candidate) - 2 - countWidth >= 2);
        prefix ??= '';
        const prefixWidth = displayWidth(prefix);
        const titleRoom = Math.max(2, usable - prefixWidth - 2 - countWidth);
        const wrapped = [];
        let part = '', width = 0;
        for (const word of layout.title.split(/(\s+)/u).filter(Boolean)) {
          const wordWidth = displayWidth(word);
          if (/^\s+$/u.test(word)) {
            if (part && width + wordWidth <= titleRoom) { part += word; width += wordWidth; }
            continue;
          }
          if (part && width + wordWidth > titleRoom) {
            wrapped.push({ text: part.trimEnd(), width: displayWidth(part.trimEnd()) });
            part = ''; width = 0;
          }
          if (wordWidth <= titleRoom) { part += word; width += wordWidth; }
          else {
            for (const char of Array.from(word)) {
              const charWidth = cellWidth(char);
              if (width + charWidth > titleRoom && part) {
                wrapped.push({ text: part, width }); part = ''; width = 0;
              }
              part += char; width += charWidth;
            }
          }
        }
        if (part || !wrapped.length) wrapped.push({ text: part.trimEnd(), width: displayWidth(part.trimEnd()) });
        const indent = ' '.repeat(prefixWidth);
        for (let i = 0; i < wrapped.length; i++) {
          const currentPrefix = i === 0 ? prefix : indent;
          const { text, width: partWidth } = wrapped[i];
          const suffix = i === 0
            ? `${' '.repeat(Math.max(2, usable - prefixWidth - partWidth - displayWidth(count)))}${count}`
            : '';
          const renderedLine = `${currentPrefix}${text}${suffix}`;
          body.push(grabbed && env.NO_COLOR === undefined
            ? grabbedLine(renderedLine, columns)
            : selected
              ? selectedLine(renderedLine, columns) : clip(renderedLine, columns));
        }
      } else {
        let title = renaming && item.id === editId
          ? `${item.header ? '' : '  '}Rename: ${renameValue}▏`
          : `  ${line}`;
        if (renaming && item.id === editId && displayWidth(title) >= columns - 1) {
          const prefix = `${item.header ? '' : '  '}Rename: `;
          const room = Math.max(0, columns - 1 - displayWidth(prefix) - 2);
          let tail = '', tailWidth = 0;
          for (const char of Array.from(renameValue).reverse()) {
            const width = cellWidth(char);
            if (tailWidth + width > room) break;
            tail = char + tail;
            tailWidth += width;
          }
          title = `${prefix}…${tail}▏`;
        }
        body.push(selected
          ? selectedLine(title, columns) : clip(title, columns));
      }
      physical = body.length;
      rowRanges.push({ start, end: physical });
    }
    const page = pageSize();
    const total = body.length;
    if (offset === null) offset = 0;
    offset = Math.min(offset, Math.max(0, total - page));
    if (favoriteAnchor && favoriteAnchor.id === selectedId) {
      const range = rowRanges[items.findIndex(item => item.id === favoriteAnchor.id)];
      if (range) {
        const max = Math.max(0, total - page);
        offset = Math.max(0, Math.min(max, range.start - favoriteAnchor.screenRow));
      }
    } else keepSelectedVisible();
    favoriteAnchor = null;
    if (interactive) {
      const visibleEnd = offset + page;
      onVisible(items.filter((item, index) => !item.header &&
        rowRanges[index] && rowRanges[index].start < visibleEnd &&
        rowRanges[index].end > offset).map(item => item.id));
    }
    const visibleBody = body.slice(offset, offset + page);
    const footer = legendRows(columns, rows).map(line => clip(line, columns));
    const content = [...top.map(line => clip(line, columns)), ...visibleBody].slice(0, rows - footer.length);
    const rendered = [...content, ...(footer.length ? Array(Math.max(0, rows - content.length - footer.length)).fill('') : []), ...footer].slice(0, rows).join('\r\n');
    if (rendered === previous) return;
    previous = rendered;
    write(`${ESC}[H${ESC}[2J${rendered}${ESC}[J`);
  }
  function onData(chunk) {
    const received = performance.now();
    clearTimeout(escapeTimer);
    escapeTimer = undefined;
    const pasteEnd = `${ESC}[201~`;
    const appendPaste = text => {
      if (renaming) renameValue += text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '');
    };
    pending += decoder.write(chunk);
    // Parse one complete key at a time; retain partial escape/UTF-8 sequences.
    while (pending) {
      if (pasting) {
        const end = pending.indexOf(pasteEnd);
        if (end < 0) {
          let keep = Math.min(pending.length, pasteEnd.length - 1);
          while (keep && !pending.endsWith(pasteEnd.slice(0, keep))) keep--;
          appendPaste(pending.slice(0, pending.length - keep));
          pending = pending.slice(pending.length - keep);
          break;
        }
        appendPaste(pending.slice(0, end));
        pending = pending.slice(end + pasteEnd.length);
        pasting = false;
        continue;
      }
      if (pending.startsWith('\x1b[200~')) {
        pending = pending.slice(6);
        pasting = true;
        continue;
      }
      let key;
      if (pending.startsWith('\x1bO')) {
        if (pending.length < 3) return;
        const ss3 = pending.slice(0, 3);
        key = ss3 === '\x1bOA' ? `${ESC}[A` : ss3 === '\x1bOB' ? `${ESC}[B`
          : ss3 === '\x1bOC' ? `${ESC}[C` : ss3 === '\x1bOD' ? `${ESC}[D` : ss3;
        pending = pending.slice(3);
        handleKey(key, received);
        continue;
      }
      if (pending.startsWith(`${ESC}]`)) {
        const bell = pending.indexOf('\x07', 2);
        const st = pending.indexOf(`${ESC}\\`, 2);
        const end = bell < 0 ? st : st < 0 ? bell : Math.min(bell, st);
        if (end < 0) {
          if (pending.length >= 64) { pending = pending.slice(64); continue; }
          return;
        }
        const response = pending.slice(2, end);
        const match = response.match(/^11;rgb:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})$/i);
        if (match) {
          terminalBackground = match.slice(1).map((hex, channel) => {
            const value = Number.parseInt(hex, 16);
            return Math.round(value * 255 / (16 ** hex.length - 1) * 0.8 + [128, 191, 255][channel] * 0.2);
          });
          previous = undefined;
          draw();
        }
        pending = pending.slice(end + (pending.slice(end, end + 2) === `${ESC}\\` ? 2 : 1));
        continue;
      }
      if (pending === ESC) {
        escapeTimer = setTimeout(() => {
          escapeTimer = undefined;
          if (pending === ESC) {
            pending = '';
            handleKey(ESC);
          }
        }, 35);
        escapeTimer.unref?.();
        return;
      }
      if (pending.startsWith('\x1b[')) {
        const match = pending.match(/^\x1b\[[0-?]*[ -/]*[@-~]/u);
        if (!match) return;
        key = match[0]; pending = pending.slice(key.length);
      } else if (pending[0] === ESC) { key = ESC; pending = pending.slice(1); }
      else { const cp = Array.from(pending)[0]; key = cp; pending = pending.slice(cp.length); }
      handleKey(key, received);
    }
    if (renaming) draw();
  }
  function handleKey(key, received) {
    if (key !== 'f' && key !== 'F') clearFavoriteFlash();
    if (key === `${ESC}[I` || key === `${ESC}[O`) {
      focused = key === `${ESC}[I`;
      if (!focused) disarm();
      return draw();
    }
    if (key === '\x03') return quit(130);
    if (renaming) {
      if (key === '\x1b') { renaming = false; previous = undefined; return draw(); }
      if (key === '\r' || key === '\n') {
        const title = renameValue.trim();
        if (title && editId !== null) onAction({ type: 'rename', id: editId, title });
        renaming = false; editId = null; previous = undefined; return draw();
      }
      if (key === '\x7f' || key === '\b') renameValue = Array.from(renameValue).slice(0, -1).join('');
      else if (!key.startsWith(ESC) && !/[\x00-\x1f\x7f]/u.test(key)) renameValue += key;
      previous = undefined; return draw();
    }
    if (key === '\x1b') {
      if (movingId !== null) { movingId = null; previous = undefined; return draw(); }
      if (armed) { disarm(); previous = undefined; return draw(); }
      return;
    }
    if (key === 'q') return quit(0);
    if (key === '?') { legendVisible = !legendVisible; previous = undefined; return draw(); }
    if (movingId !== null) {
      if (key === 'b') {
        disarm();
        movingId = null;
        previous = undefined;
        return draw();
      }
      if (key === `${ESC}[A` || key === `${ESC}[B`) {
        const grabbed = items.find(item => item.id === movingId);
        onAction({ type: grabbed?.header ? 'move' : 'move-session',
          id: movingId, delta: key === `${ESC}[A` ? -1 : 1 });
      }
      return;
    }
    if (key === '\r' && selectedId !== null) acknowledgeSelected();
    else if (key === '\n') return;
    else if (key === 'd' || key === 'D') return requestHide(received, 'hide');
    else if (key === '\x04') return requestHide(received, 'delete');
    else if (key === `${ESC}[C`) return requestHide(received, 'compact');
    else if (key === `${ESC}[D`) return requestHide(received, 'fork');
    else if ((key === 'f' || key === 'F') && selectedId !== null) {
      const item = items.find(item => item.id === selectedId);
      if (item && !item.header) {
        disarm();
        clearFavoriteFlash();
        const range = rowRanges[items.findIndex(row => row.id === item.id)];
        favoriteAnchor = range ? { id: item.id, screenRow: range.start - (offset ?? 0) } : null;
        favoriteFlash = item.id;
        favoriteFlashTimer = setTimeout(() => {
          favoriteFlash = null;
          favoriteFlashTimer = undefined;
          draw();
        }, 1000);
        favoriteFlashTimer.unref?.();
        onAction({ type: 'favorite', id: item.id });
      }
    }
    else if (key === '\x18' && selectedId !== null) acknowledgeSelected();
    else if (key === 'b' && selectedId !== null) {
      disarm();
      movingId = selectedId;
      previous = undefined;
      return draw();
    }
    else if (key === '\x12') { disarm(); onAction({ type: 'reset' }); }
    else if ((key === 'r' || key === 'R' || key === `${ESC}[1;5C`) && selectedId !== null) {
      const item = items.find(item => item.id === selectedId);
      if (item && !item.header) { disarm(); renaming = true; editId = item.id; renameValue = item.title; }
    }
    else if (key === '\x1b[A') {
      const index = items.findIndex(item => item.id === selectedId);
      if (items.length) selectedId = items[Math.max(0, index < 0 ? 0 : index - 1)].id;
    }
    else if (key === '\x1b[B') {
      const index = items.findIndex(item => item.id === selectedId);
      if (items.length) selectedId = items[Math.min(items.length - 1, index < 0 ? 0 : index + 1)].id;
    }
    else if (key === '\x1b[5~') {
      const current = items.findIndex(item => item.id === selectedId);
      const range = rowRanges[current];
      if (!range) return;
      if (range.end - range.start > pageSize()) {
        const nextOffset = Math.max(range.start, (offset ?? 0) - pageSize());
        if (nextOffset === offset && current > 0) {
          selectedId = items[current - 1].id;
          offset = Math.max(0, rowRanges[current - 1].start - pageSize());
        } else offset = nextOffset;
      } else {
        const total = rowRanges.at(-1)?.end ?? 0;
        const max = Math.max(0, total - pageSize());
        const target = Math.max(0, range.start - pageSize());
        offset = Math.min(max, target);
        const at = rowRanges.findIndex(row => row.start <= target && row.end > target);
        if (at >= 0) selectedId = items[at]?.id ?? selectedId;
      }
    }
    else if (key === '\x1b[6~') {
      const current = items.findIndex(item => item.id === selectedId);
      const range = rowRanges[current];
      if (!range) return;
      const max = Math.max(0, (rowRanges.at(-1)?.end ?? 0) - pageSize());
      if (range.end - range.start > pageSize()) {
        const nextOffset = Math.min(range.end - pageSize(), (offset ?? 0) + pageSize());
        if ((nextOffset === offset || (offset ?? 0) + pageSize() >= range.end) && current < items.length - 1) {
          selectedId = items[current + 1].id;
          offset = rowRanges[current + 1].start;
        } else offset = nextOffset;
      } else {
        const total = rowRanges.at(-1)?.end ?? 0;
        const target = Math.min(total - 1, range.start + pageSize());
        offset = Math.min(max, target);
        const at = rowRanges.findIndex(row => row.start <= target && row.end > target);
        if (at >= 0) selectedId = items[at]?.id ?? selectedId;
      }
    }
    else return;
    if (armed && armed.id !== selectedId) disarm();
    keepSelectedVisible();
    previous = undefined;
    draw();
  }
  function acknowledgeSelected() {
    const item = items.find(item => item.id === selectedId);
    if (!item || item.header || !item.canAcknowledge) return;
    preserveSlot = items.slice(0, items.indexOf(item)).filter(row => !row.header).length;
    onAction({ type: 'acknowledge', id: selectedId });
    // Callers may not synchronously publish a new frame.
    preserveSlot = null;
  }
  function onResize() { keepSelectedVisible(); previous = undefined; draw(); }
  function close() {
    if (closed) return;
    closed = true;
    disarm();
    clearFavoriteFlash();
    clearTimeout(escapeTimer);
    escapeTimer = undefined;
    if (interactive) {
      input.off('data', onData);
      output.off?.('resize', onResize);
      if (input.isRaw !== wasRaw) input.setRawMode?.(wasRaw);
      input.pause();
      write(`${ESC}[?1004l${ESC}[?2004l${ESC}[?1049l${ESC}[?25h`);
    }
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    process.off('exit', close);
  }
  function quit(code) {
    close();
    process.exit(code);
  }
  function onSigint() { quit(130); }
  function onSigterm() { quit(143); }

  if (interactive) {
    write(`${ESC}[?1049h${ESC}[?2004h${ESC}[?1004h${ESC}[?25l`);
    wasRaw = Boolean(input.isRaw);
    input.setRawMode?.(true);
    input.resume();
    input.on('data', onData);
    output.on?.('resize', onResize);
    // Ask the terminal for its actual default background once.
    if (env.NO_COLOR === undefined) write(`${ESC}]11;?\x07`);
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    process.once('exit', close);
  }

  return {
    interactive,
    render(nextLines, options = {}) {
      if (closed) return;
      const oldSessionIndex = items.slice(0, Math.max(0, items.findIndex(item => item.id === selectedId)))
        .filter(item => !item.header).length;
      lines = nextLines;
      headerCount = Math.max(0, Math.min(lines.length, options.headerCount ?? 1));
      items = Array.isArray(options.items) ? options.items : [];
      if (movingId !== null && !items.some(item => item.id === movingId)) movingId = null;
      if (armed && !items.some(item => item.id === armed.id)) disarm();
      if (preserveSlot !== null) {
        const sessions = items.filter(item => !item.header);
        selectedId = sessions[Math.min(preserveSlot, sessions.length - 1)]?.id ?? null;
        preserveSlot = null;
      } else if (!items.some(item => item.id === selectedId)) {
        if (renaming) { renaming = false; editId = null; }
        const sessions = items.filter(item => !item.header);
        selectedId = sessions[Math.min(oldSessionIndex, sessions.length - 1)]?.id
          ?? items[0]?.id ?? null;
      }
      if (armed && armed.id !== selectedId) disarm();
      // Recompute physical ranges before positioning the selected occurrence.
      draw();
    },
    close,
  };
}
