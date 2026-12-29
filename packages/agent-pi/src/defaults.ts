/** Every default of @rien7/agent/pi, in one place (docs/defaults.md lists them). */
export const piDefaults = {
  /** `userMessage` (and prompts and steers through it). */
  userMessage: {
    /** An image's media type by its file's extension, when the image gives none. */
    mediaTypes: {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".gif": "image/gif",
      ".webp": "image/webp",
    } as Readonly<Record<string, string>>,
    /** The media type of an image whose extension is not in `mediaTypes`. */
    mediaType: "image/png",
  },
  /** `piHost`. */
  host: {
    /** Where a failure to save a transcript, or a repair of one, goes (the run goes on). */
    onError: (error: unknown): void => console.error(error),
  },
} as const;
