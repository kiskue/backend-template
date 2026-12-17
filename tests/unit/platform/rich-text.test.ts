import { describe, expect, it } from 'vitest';
import { richText } from '../../../src/api/v1/fields.js';
import { cleanHtml } from '../../../src/platform/security/rich-text.js';

describe('text with layout', () => {
  it('keeps simple layout', () => {
    const html = '<h2>Kape</h2><p>Strong &amp; <strong>fresh</strong><br /></p><ul><li>250 g</li></ul>';
    expect(cleanHtml(html)).toBe(html);
  });

  it.each([
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<svg/onload=alert(1)>',
    '<p onclick="alert(1)" style="position:fixed">x</p>',
    '<a href="javascript:alert(1)">x</a>',
    '<a href=" java\tscript:alert(1)">x</a>',
    '<a href="data:text/html,<script>alert(1)</script>">x</a>',
    '<a href="//evil.test">x</a>',
    '<iframe src="https://evil.test"></iframe>',
    '<form action="https://evil.test"><input name="password"></form>',
    '<math><mtext></p><style><img src=x onerror=alert(1)></style></mtext></math>',
    '<<script>script>alert(1)<</script>/script>',
    '<style>*{background:url(https://evil.test)}</style>',
  ])('removes everything that could run or load something: %s [ISO 8.28]', (html) => {
    expect(cleanHtml(html)).not.toMatch(/<(?!\/?(p|a)\b)|on\w+=|script:|data:|href|style=/i);
  });

  it('protects the page that a link leaves', () => {
    expect(cleanHtml('<a href="https://shop.test" target="_blank">Shop</a>')).toBe(
      '<a href="https://shop.test" rel="noopener noreferrer nofollow">Shop</a>',
    );
  });

  it('is measured after cleaning, because that is what must fit in the database', () => {
    const field = richText(100);
    expect(field.safeParse('a'.repeat(100)).success).toBe(true);
    expect(field.safeParse('<a>'.repeat(30)).error?.issues[0]?.message).toBe('This text is too long');
  });
});
