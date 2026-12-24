import { BrowserConnectorError } from './bridgeClient.js';

const bits: Record<string, number> = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Shift: 8 };
const named: Record<string, [number, string?]> = {
  Enter: [13], Tab: [9], Escape: [27], Backspace: [8], Delete: [46],
  Insert: [45], Home: [36], End: [35], PageUp: [33], PageDown: [34],
  ArrowLeft: [37], ArrowUp: [38], ArrowRight: [39], ArrowDown: [40], Space: [32, ' '],
};

export function modifierMask(names: string[]) {
  let mask = 0;
  for (const name of names) {
    const bit = Object.hasOwn(bits, name) ? bits[name] : 0;
    if (!bit || (mask & bit)) throw new BrowserConnectorError('invalid_modifier', 'Use each of Control, Shift, Alt or Meta at most once. No input was sent.');
    mask |= bit;
  }
  return mask;
}

export function keyboardDescriptor(input: string): Record<string, unknown> {
  // A literal plus is a key, including in Control++.
  const parts = input.endsWith('++') ? [...input.slice(0, -2).split('+'), '+'] : input === '+' ? ['+'] : input.split('+');
  const name = parts.pop()!;
  const modifiers = modifierMask(parts);
  const printable = !(modifiers & 7);
  if (Object.hasOwn(named, name)) {
    const [windowsVirtualKeyCode, character] = named[name];
    return { key: character ?? name, code: name, windowsVirtualKeyCode, modifiers,
      ...(character && printable ? { text: character, unmodifiedText: character } : {}) };
  }
  if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(name)) {
    return { key: name, code: name, windowsVirtualKeyCode: 111 + Number(name.slice(1)), modifiers };
  }
  if ([...name].length !== 1 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new BrowserConnectorError('unsupported_key', 'Unknown key name. Use a single key or a chord such as Control+Shift+A. No input was sent.');
  }
  const letter = /^[a-z]$/i.test(name), digit = /^\d$/.test(name);
  const key = letter && modifiers ? (modifiers & 8 ? name.toUpperCase() : name.toLowerCase()) : name;
  return { key, modifiers,
    ...(letter || digit ? { code: (letter ? 'Key' : 'Digit') + name.toUpperCase(), windowsVirtualKeyCode: name.toUpperCase().charCodeAt(0) } : {}),
    ...(printable ? { text: key, unmodifiedText: key } : {}),
  };
}

// Executed on the resolved DOM element. Arguments are passed by value.
export const fillElement = `function(value, by) {
  if (this.matches(':disabled') || this.closest('[inert]')) return {error:'disabled'};
  if (this instanceof HTMLSelectElement) {
    if (this.multiple) return {error:'multiple_select'};
    const options = Array.from(this.options);
    const values = options.filter(option => option.value === value);
    const matches = by === 'label' || (by === 'auto' && !values.length)
      ? options.filter(option => option.label === value) : values;
    if (matches.length !== 1) return {error:matches.length ? 'ambiguous_option' : 'missing_option'};
    const option = matches[0];
    if (option.matches(':disabled')) return {error:'disabled_option'};
    const originalValue = option.value, originalLabel = option.label;
    this.scrollIntoView({block:'center',inline:'center'});
    this.focus();
    if (!this.isConnected || this.multiple || this.matches(':disabled') || this.options[option.index] !== option ||
        option.matches(':disabled') || option.value !== originalValue || option.label !== originalLabel) return {error:'option_changed'};
    this.selectedIndex = option.index;
    this.dispatchEvent(new Event('input', {bubbles:true}));
    this.dispatchEvent(new Event('change', {bubbles:true}));
    return {tag:this.tagName, value:this.value, label:option.label,
      verified:this.isConnected && this.selectedOptions[0] === option && option.value === originalValue};
  }
  if (by !== 'auto' || this.type === 'file' || this.readOnly ||
      !(this.isContentEditable || this instanceof HTMLTextAreaElement || this instanceof HTMLInputElement)) return {error:'not_editable'};
  this.scrollIntoView({block:'center',inline:'center'});
  this.focus();
  if (this.isContentEditable) this.textContent = value;
  else {
    const proto = this instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(this, value);
  }
  this.dispatchEvent(new Event('input', {bubbles:true}));
  this.dispatchEvent(new Event('change', {bubbles:true}));
  return {tag:this.tagName, value:this.value ?? this.textContent};
}`;

export const scrollElement = `function(direction, pixels) {
  const el = this;
  const horizontal = direction === 'left' || direction === 'right';
  const distance = pixels ?? Math.max(1, Math.floor((horizontal ? el.clientWidth : el.clientHeight) * 0.8));
  const before = {x:el.scrollLeft, y:el.scrollTop};
  const offset = direction === 'up' || direction === 'left' ? -distance : distance;
  if (direction === 'top' || direction === 'bottom') el.scrollTo({top:direction === 'top' ? 0 : el.scrollHeight, behavior:'instant'});
  else el.scrollBy({left:horizontal ? offset : 0, top:horizontal ? 0 : offset, behavior:'instant'});
  return {before, x:el.scrollLeft, y:el.scrollTop, moved:before.x !== el.scrollLeft || before.y !== el.scrollTop,
    atTop:el.scrollTop <= 0, atBottom:el.scrollTop + el.clientHeight >= el.scrollHeight - 1};
}`;
