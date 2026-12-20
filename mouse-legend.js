// Compact PC mouse-controls legend with re-assignable Left / Middle / Right buttons.
const STORE_KEY = 'xsMouse';
const BUTTONS = ['left', 'middle', 'right'];
const BUTTON_INDEX = { left: 0, middle: 1, right: 2 };
const BUTTON_LABEL = { left: 'Left', middle: 'Middle', right: 'Right' };
const ACTIONS = [
  ['orbit', 'Rotate / Orbit'],
  ['pan', 'Pan'],
  ['menu', 'Part Menu'],
  ['select', 'Select Part'],
  ['off', 'Off'],
];
const ACTION_IDS = new Set(ACTIONS.map(([id]) => id));
const DEFAULTS = { left: 'pan', middle: 'orbit', right: 'menu' };

function cloneDefaults() { return { ...DEFAULTS }; }

function readStored() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return cloneDefaults();
    const next = cloneDefaults();
    for (const btn of BUTTONS) {
      if (ACTION_IDS.has(raw[btn])) next[btn] = raw[btn];
    }
    return next;
  } catch (e) {
    return cloneDefaults();
  }
}

function persist(bindings) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(bindings)); } catch (e) {}
}

function isDefault(bindings) {
  return BUTTONS.every(btn => bindings[btn] === DEFAULTS[btn]);
}

function buttonFor(bindings, action) {
  return BUTTONS.find(btn => bindings[btn] === action) || null;
}

function actionLabel(action, bindings) {
  if (action === 'pan' && !buttonFor(bindings, 'select')) return 'Pan & tap-select';
  const found = ACTIONS.find(([id]) => id === action);
  return found ? found[1] : action;
}

export function installMouseLegend({ canvas, controls, THREE, hintEl }) {
  let bindings = readStored();
  const root = document.getElementById('mouseLegend');
  const resetBtn = document.getElementById('mouseReset');
  const selects = {};
  if (root) {
    root.querySelectorAll('select[data-btn]').forEach(sel => { selects[sel.dataset.btn] = sel; });
  }

  function menuButton() {
    const btn = buttonFor(bindings, 'menu');
    return btn == null ? null : BUTTON_INDEX[btn];
  }

  function selectButton() {
    const dedicated = buttonFor(bindings, 'select');
    if (dedicated) return BUTTON_INDEX[dedicated];
    const pan = buttonFor(bindings, 'pan');
    return pan == null ? null : BUTTON_INDEX[pan];
  }

  function isBound(button) {
    const name = BUTTONS.find(btn => BUTTON_INDEX[btn] === button);
    return !!(name && bindings[name] !== 'off');
  }

  function applyControls() {
    const map = {
      orbit: THREE.MOUSE.ROTATE,
      pan: THREE.MOUSE.PAN,
      menu: -1,
      select: -1,
      off: -1,
    };
    controls.mouseButtons.LEFT = map[bindings.left];
    controls.mouseButtons.MIDDLE = map[bindings.middle];
    controls.mouseButtons.RIGHT = map[bindings.right];
  }

  function syncHint() {
    if (!hintEl) return;
    const bits = [];
    for (const btn of ['middle', 'left', 'right']) {
      const action = bindings[btn];
      const name = BUTTON_LABEL[btn].toLowerCase();
      if (action === 'orbit') bits.push(`${name}-drag to orbit`);
      else if (action === 'pan') bits.push(`${name}-drag to pan`);
      else if (action === 'menu') bits.push(`${name}-click or ${name}-hold a part for the menu`);
      else if (action === 'select') bits.push(`${name}-click a part to select it`);
    }
    if (!buttonFor(bindings, 'select') && buttonFor(bindings, 'pan')) bits.push('tap a part to select it');
    bits.push('pinch or scroll to zoom');
    bits.push('Ask or hold V to question a part');
    bits.push('Isolate to fade everything else');
    bits.push('Make Transparent to see through a part');
    hintEl.textContent = bits.join(' · ');
  }

  function syncLegend() {
    if (!root) return;
    for (const btn of BUTTONS) {
      const sel = selects[btn];
      if (!sel) continue;
      sel.innerHTML = ACTIONS.map(([id, label]) => {
        const text = id === 'pan' ? actionLabel('pan', bindings) : label;
        return `<option value="${id}">${text}</option>`;
      }).join('');
      sel.value = bindings[btn];
    }
    if (resetBtn) resetBtn.hidden = isDefault(bindings);
  }

  function applyAll() {
    applyControls();
    syncLegend();
    syncHint();
    persist(bindings);
  }

  function setBinding(btn, action) {
    if (!BUTTONS.includes(btn) || !ACTION_IDS.has(action)) return;
    const prev = bindings[btn];
    if (action !== 'off') {
      for (const other of BUTTONS) {
        if (other !== btn && bindings[other] === action) bindings[other] = prev;
      }
    }
    bindings[btn] = action;
    applyAll();
  }

  function reset() {
    bindings = cloneDefaults();
    applyAll();
  }

  if (root) {
    root.addEventListener('change', e => {
      const sel = e.target.closest('select[data-btn]');
      if (!sel) return;
      setBinding(sel.dataset.btn, sel.value);
    });
  }
  if (resetBtn) resetBtn.addEventListener('click', reset);

  applyAll();

  return {
    get bindings() { return { ...bindings }; },
    menuButton,
    selectButton,
    isBound,
    setBinding,
    reset,
    isSelectEvent(e) {
      if (e.pointerType && e.pointerType !== 'mouse') return e.button === 0;
      const btn = selectButton();
      return btn != null && e.button === btn;
    },
    isMenuEvent(e) {
      const btn = menuButton();
      if (btn == null) return false;
      if (e.pointerType && e.pointerType !== 'mouse') return e.button === 2 || e.button === btn;
      return e.button === btn;
    },
  };
}
