// bun:ffi stub for Node runtime. All call sites in pi-ai/pi-utils wrap dlopen
// in try/catch and degrade gracefully (credential vault disabled, process name,
// terminal guard no-op).
export const FFIType = {
  void: "void",
  ptr: "ptr",
  i8: "i8",
  u8: "u8",
  i16: "i16",
  u16: "u16",
  i32: "i32",
  u32: "u32",
  i64: "i64",
  u64: "u64",
  f32: "f32",
  f64: "f64",
  bool: "bool",
  cstring: "cstring",
  char: "char",
};

export function ptr(value) { return value; }

export function dlopen() {
  throw new Error("bun:ffi is not available under Node runtime");
}

export default { FFIType, ptr, dlopen };
