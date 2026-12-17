import sanitizeHtml from 'sanitize-html';

const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: ['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'h2', 'h3', 'blockquote', 'a'],
  allowedAttributes: { a: ['href', 'rel'] },
  allowedSchemes: ['https', 'mailto', 'tel'],
  allowProtocolRelative: false,
  transformTags: { a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer nofollow' }) },
};

/**
 * Keeps simple layout, such as bold, lists and links, and removes everything that could run code. Only for
 * fields that a page shows as HTML. Other text is stored as it was typed, because `<3` and `O'Brien` are fine
 * there and every front end escapes it.
 */
export const cleanHtml = (html: string): string => sanitizeHtml(html, OPTIONS).trim();
