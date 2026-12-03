/** Context overflow handling (card 43.3) in both languages. */
export const contextOverflowFa = {
  title: 'سرریز کانتکست',
  help: 'وقتی هیچ مدلی کانتکست کافی برای یک درخواست ندارد، gateway چه کند. system prompt، تعریف ابزارها و آخرین پیام کاربر همیشه می‌مانند و هیچ tool_use بدون tool_result خودش حذف نمی‌شود.',
  modes: {
    error: 'خطا (پیش‌فرض)',
    truncate: 'حذف نوبت‌های قدیمی',
    summarize: 'خلاصه‌سازی نوبت‌های قدیمی',
  },
  hints: {
    error: 'درخواست مثل قبل با context_length_exceeded رد می‌شود.',
    truncate: 'قدیمی‌ترین پیام‌ها تا جایی حذف می‌شوند که درخواست در بزرگ‌ترین کانتکست جا شود.',
    summarize:
      'پیام‌های حذف‌شده با یک مدل کوچک از مسیر خود gateway و با همان کلید خلاصه می‌شوند؛ اگر نشد، فقط حذف می‌شوند.',
  },
  summaryModel: 'مدل خلاصه‌ساز (مدل، alias یا combo)',
  marker:
    'پاسخ کوتاه‌شده هدر x-dirouter-context-truncated دارد و در لاگ درخواست ثبت می‌شود. درخواستی با x-dirouter-context-overflow: error همیشه خطا می‌گیرد.',
  save: 'ذخیره',
  saved: 'ذخیره شد.',
} as const;

export const contextOverflowEn = {
  title: 'Context overflow',
  help: 'What the gateway does when no model has the context for a request. The system prompt, the tool definitions and the latest user message always stay, and a tool_use is never removed without its tool_result.',
  modes: {
    error: 'Error (default)',
    truncate: 'Drop the oldest turns',
    summarize: 'Summarize the oldest turns',
  },
  hints: {
    error: 'The request fails with context_length_exceeded, as before.',
    truncate: 'The oldest messages are removed until the request fits the largest context window.',
    summarize:
      'The removed messages are summarized by a small model, called through the gateway with the same key; if that fails they are only removed.',
  },
  summaryModel: 'Summary model (model, alias or combo)',
  marker:
    'A shortened answer carries the x-dirouter-context-truncated header and is marked in the request log. A request with x-dirouter-context-overflow: error always gets the error.',
  save: 'Save',
  saved: 'Saved.',
};
