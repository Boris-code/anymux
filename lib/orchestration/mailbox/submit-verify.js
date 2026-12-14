const DEFAULT_VERIFY_DELAY_MS = 450;

function extractPointerAnchor(pointerLine) {
  const clean = String(pointerLine || '').trim();
  const cmdMatch = clean.match(/`(anymux\s+mail\s+check[^`]+)`/);
  return cmdMatch ? cmdMatch[1].trim() : clean.slice(0, 64);
}

/**
 * Checks whether the staged pointer still sits unsubmitted inside the pane's active
 * bottom prompt area (e.g., if a TUI composer swallowed the Enter keystroke).
 */
export function isPointerHeldInPrompt(screenText, pointerLine) {
  const anchor = extractPointerAnchor(pointerLine);
  if (!anchor || !screenText) return false;

  const lines = String(screenText)
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter(Boolean);

  if (!lines.length) return false;

  const tail = lines.slice(-12);
  const lastIdx = tail.length - 1;
  const promptPrefixRe = /^\s*(?:[│|]\s*)?(?:>|›|❯|%|\$|#)\s/;
  const isFooterOnly = (below) => below.every((l) =>
    /^[─━\-=\s│◆●○◐◓◑◒✓·]*$/.test(l)
    || /\b(AUTO|READY|WORK|WORKER|ctx)\b/i.test(l)
  );

  for (let i = tail.length - 1; i >= 0; i--) {
    if (tail[i].includes(anchor)) {
      if (i === lastIdx) return true;
      if (promptPrefixRe.test(tail[i]) && lastIdx - i <= 5 && isFooterOnly(tail.slice(i + 1))) {
        return true;
      }
      return false;
    }
    if (promptPrefixRe.test(tail[i]) && lastIdx - i <= 6) {
      let endIdx = lastIdx;
      while (endIdx > i && isFooterOnly([tail[endIdx]])) endIdx -= 1;
      const joined = tail.slice(i, endIdx + 1).join(' ').replace(/\s+/g, ' ');
      if (joined.includes(anchor)) return true;
    }
  }
  return false;
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export async function verifyAndResubmit({
  paneId,
  pointerLine,
  capturePane,
  sendEnter,
  verifyDelayMs = DEFAULT_VERIFY_DELAY_MS,
  isStillCurrent = () => true,
  sleep = defaultSleep,
} = {}) {
  if (typeof capturePane !== 'function' || typeof sendEnter !== 'function') {
    return { submitted: true, held: false, resubmitted: false };
  }

  await sleep(verifyDelayMs);
  if (!isStillCurrent()) {
    return { submitted: false, held: false, resubmitted: false };
  }

  let screen = '';
  try {
    screen = await capturePane(paneId);
  } catch {
    return { submitted: true, held: false, resubmitted: false };
  }

  if (!isPointerHeldInPrompt(screen, pointerLine)) {
    return { submitted: true, held: false, resubmitted: false };
  }

  if (!isStillCurrent()) {
    return { submitted: false, held: true, resubmitted: false };
  }

  try {
    await sendEnter(paneId);
  } catch {
    return { submitted: false, held: true, resubmitted: false };
  }

  await sleep(verifyDelayMs);
  if (!isStillCurrent()) {
    return { submitted: false, held: false, resubmitted: true };
  }

  try {
    const after = await capturePane(paneId);
    const stillHeld = isPointerHeldInPrompt(after, pointerLine);
    return { submitted: !stillHeld, held: stillHeld, resubmitted: true };
  } catch {
    return { submitted: true, held: false, resubmitted: true };
  }
}
