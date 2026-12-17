/** The languages of messages. Add one here, and the code compiles again once every message has it. */
export const LANGUAGES = ['en', 'fil'] as const;
export type Language = (typeof LANGUAGES)[number];

/** People can switch these off for their phones. Messages about security always arrive. */
export const OPTIONAL_CATEGORIES = ['orders', 'general'] as const;
export type OptionalCategory = (typeof OPTIONAL_CATEGORIES)[number];
export const CATEGORIES = [...OPTIONAL_CATEGORIES, 'security'] as const;
export type Category = (typeof CATEGORIES)[number];

export interface Wording<Data> {
  title: string;
  /** Goes through Expo, Google and Apple, and shows on a locked phone. So it can't have any data in it. */
  push: string;
  /** Only shown in the app, so it may have an amount or a name in it. */
  inbox: string | ((data: Data) => string);
}

/** One kind of message to people. */
export interface NotificationKind<Data> extends Record<Language, Wording<Data>> {
  category: Category;
  /** What a tap opens. The app has a screen for each name, and opens the inbox when it doesn't know one. */
  screen: string;
}

/** Describes a kind of message, for `notifications.tell()`. `Data` is what the text in the inbox needs. */
export const defineNotification = <Data extends object = object>(kind: NotificationKind<Data>) => kind;
