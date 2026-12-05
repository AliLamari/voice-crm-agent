/**
 * The shape a page helper returns: a value or a typed refusal. Refusals are
 * content for the model, not crashes — only `page-error` means the app itself
 * broke.
 */
export type ActionFailure = {
  ok: false;
  code: "unsupported-field" | "not-on-form" | "validation" | "duplicate" | "no-record" | "page-error";
  message: string;
};

export type ActionResult<T> = { ok: true; value: T } | ActionFailure;
