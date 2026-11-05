import * as dependency from './dependency';
export function nested(action, events) {
  try {
    try {
      events.push('body');
      return action();
    } catch (error) {
      events.push('inner');
      throw error;
    } finally {
      events.push('finally');
    }
  } catch (error) {
    events.push('outer');
    return error;
  }
}
export function override(action, cleanup, events) {
  try {
    try { action(); }
    finally { events.push('cleanup'); return cleanup(); }
  } catch (error) {
    events.push('catch'); return error;
  }
}
export function catching(action, recover, cleanup) {
  let result;
  try {
    try { result = action(); }
    catch (error) { result = recover(error); }
    finally { cleanup(); }
  } catch (error) { return error; }
  return result;
}
export function make(seed) {
  return {
    constant: 3,
    add(value) { return seed + this.constant + value; },
    change(value) { seed = value; },
    invoke(action) { return action(this); },
    get value() { return seed; },
    set value(next) { seed = next; },
    inherited(value) { return super.inherited(value); },
    callable: function(value) { this.value = value; return this; }
  };
}
export function namespace() { return dependency; }
export async function awaited(action, events) {
  try {
    try {
      const result = await action();
      events.push('value');
      return result;
    } catch (error) {
      events.push('inner');
      throw error;
    } finally {
      events.push('finally');
    }
  } catch (error) {
    events.push('outer');
    return error;
  }
}
export function looping(limit, tick, events) {
  let index = 0;
  try {
    while (index < limit) {
      try {
        tick(index); tick(index + 1); tick(index + 2); tick(index + 3);
        events.push(index);
        index++;
      } catch (error) {
        events.push('inner');
        throw error;
      }
    }
  } catch (error) { events.push('outer'); return error; }
  return index;
}

export function incrementing(input) {
  try { input++; return input; }
  catch (error) { return error; }
}
