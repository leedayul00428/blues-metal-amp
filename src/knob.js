/**
 * Tactile Vertical-Drag Rotary Touch Knob Component
 * Optimized for Galaxy Tab touchscreens (Pointer Events + setPointerCapture + touch-action: none)
 *
 * Features:
 *  - Drag vertically up/down to sweep value smoothly without page scrolling
 *  - Double-tap to reset to default value
 *  - Keyboard ArrowUp/ArrowDown/Home/End accessibility
 *  - Crisp SVG value arc + machined hardware dial indicator
 */

const ARC_START_DEG = -135;
const ARC_END_DEG = 135;
const ARC_SPAN_DEG = ARC_END_DEG - ARC_START_DEG; // 270 deg
const RADIUS = 25;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const ARC_LENGTH = CIRCUMFERENCE * (ARC_SPAN_DEG / 360);

export class TouchKnob {
  constructor(containerEl, config) {
    this.el = containerEl;
    this.id = config.id;
    this.label = config.label;
    this.min = config.min;
    this.max = config.max;
    this.step = config.step ?? 0.1;
    this.defaultValue = config.defaultValue ?? config.value ?? config.min;
    this.value = config.value ?? this.defaultValue;
    this.scale = config.scale || 'linear'; // 'linear' | 'log'
    this.format = config.format || ((v) => v.toFixed(1));
    this.size = config.size || 'md'; // 'lg' | 'md' | 'sm'
    this.onChange = config.onChange || (() => {});

    this.dragging = false;
    this.startY = 0;
    this.startNorm = 0;
    this.lastTapTime = 0;

    this._render();
    this._bindEvents();
    this.setValue(this.value, false);
  }

  _valueToNorm(val) {
    const clamped = Math.max(this.min, Math.min(this.max, val));
    if (this.scale === 'log' && this.min > 0) {
      return Math.log(clamped / this.min) / Math.log(this.max / this.min);
    }
    return (clamped - this.min) / (this.max - this.min);
  }

  _normToValue(norm) {
    const n = Math.max(0, Math.min(1, norm));
    let raw;
    if (this.scale === 'log' && this.min > 0) {
      raw = this.min * Math.pow(this.max / this.min, n);
    } else {
      raw = this.min + n * (this.max - this.min);
    }
    if (this.step > 0) {
      raw = Math.round(raw / this.step) * this.step;
    }
    return Math.max(this.min, Math.min(this.max, Number(raw.toFixed(4))));
  }

  _render() {
    this.el.classList.add('knob-control', `knob-${this.size}`);
    this.el.innerHTML = `
      <div class="knob-dial"
           id="knob-${this.id}"
           role="slider"
           tabindex="0"
           aria-label="${this.label}"
           aria-valuemin="${this.min}"
           aria-valuemax="${this.max}"
           aria-valuenow="${this.value}">
        <svg class="knob-svg" viewBox="0 0 64 64" aria-hidden="true">
          <circle class="knob-track"
                  cx="32" cy="32" r="${RADIUS}"
                  stroke-dasharray="${ARC_LENGTH.toFixed(2)} ${CIRCUMFERENCE.toFixed(2)}"
                  transform="rotate(135 32 32)" />
          <circle class="knob-arc"
                  cx="32" cy="32" r="${RADIUS}"
                  stroke-dasharray="0 ${CIRCUMFERENCE.toFixed(2)}"
                  transform="rotate(135 32 32)" />
        </svg>
        <div class="knob-cap">
          <div class="knob-pointer"></div>
        </div>
      </div>
      <div class="knob-meta">
        <span class="knob-label">${this.label}</span>
        <span class="knob-value"></span>
      </div>
    `;

    this.dialEl = this.el.querySelector('.knob-dial');
    this.arcEl = this.el.querySelector('.knob-arc');
    this.capEl = this.el.querySelector('.knob-cap');
    this.valEl = this.el.querySelector('.knob-value');
  }

  _bindEvents() {
    const dial = this.dialEl;

    dial.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();

      // Double-tap resets knob to default value
      const now = performance.now();
      if (now - this.lastTapTime < 280) {
        this.lastTapTime = 0;
        this.setValue(this.defaultValue, true);
        return;
      }
      this.lastTapTime = now;

      this.dragging = true;
      this.startY = e.clientY;
      this.startNorm = this._valueToNorm(this.value);
      dial.classList.add('is-dragging');
      try {
        dial.setPointerCapture(e.pointerId);
      } catch {}
    });

    dial.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      e.preventDefault();
      // 155 px vertical drag = full sweep (comfortable on 11"~12.4" Galaxy Tab)
      const sensitivity = e.shiftKey ? 420 : 155;
      const dy = this.startY - e.clientY;
      const nextNorm = Math.max(0, Math.min(1, this.startNorm + dy / sensitivity));
      const nextVal = this._normToValue(nextNorm);
      if (nextVal !== this.value) {
        this.setValue(nextVal, true);
      }
    });

    const endDrag = (e) => {
      if (!this.dragging) return;
      this.dragging = false;
      dial.classList.remove('is-dragging');
      try {
        if (dial.hasPointerCapture(e.pointerId)) {
          dial.releasePointerCapture(e.pointerId);
        }
      } catch {}
    };

    dial.addEventListener('pointerup', endDrag);
    dial.addEventListener('pointercancel', endDrag);

    // Mouse wheel convenience on desktop testing
    dial.addEventListener('wheel', (e) => {
      e.preventDefault();
      const dir = e.deltaY < 0 ? 1 : -1;
      const norm = this._valueToNorm(this.value) + dir * 0.035;
      this.setValue(this._normToValue(norm), true);
    }, { passive: false });

    // Accessible keyboard support
    dial.addEventListener('keydown', (e) => {
      const fine = e.shiftKey ? 0.01 : 0.04;
      let handled = true;
      if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
        this.setValue(this._normToValue(this._valueToNorm(this.value) + fine), true);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
        this.setValue(this._normToValue(this._valueToNorm(this.value) - fine), true);
      } else if (e.key === 'Home') {
        this.setValue(this.min, true);
      } else if (e.key === 'End') {
        this.setValue(this.max, true);
      } else {
        handled = false;
      }
      if (handled) e.preventDefault();
    });
  }

  setValue(val, emit = false) {
    const clamped = Math.max(this.min, Math.min(this.max, val));
    this.value = clamped;
    const norm = this._valueToNorm(clamped);
    const angle = ARC_START_DEG + norm * ARC_SPAN_DEG;
    const fillLen = Math.max(0, norm * ARC_LENGTH);

    this.capEl.style.transform = `rotate(${angle.toFixed(1)}deg)`;
    this.arcEl.setAttribute('stroke-dasharray', `${fillLen.toFixed(2)} ${CIRCUMFERENCE.toFixed(2)}`);
    this.valEl.textContent = this.format(clamped);
    this.dialEl.setAttribute('aria-valuenow', String(clamped));
    this.dialEl.setAttribute('aria-valuetext', this.format(clamped));

    if (emit) {
      this.onChange(clamped);
    }
  }
}
