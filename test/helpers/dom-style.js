/** Minimal CSSStyleDeclaration surface for DOM test doubles. */
export function createStyleDeclaration() {
  return {
    setProperty(name, value) {
      this[name] = String(value);
    },
    getPropertyValue(name) {
      return this[name] == null ? '' : String(this[name]);
    },
    removeProperty(name) {
      const previous = this.getPropertyValue(name);
      delete this[name];
      return previous;
    },
  };
}
