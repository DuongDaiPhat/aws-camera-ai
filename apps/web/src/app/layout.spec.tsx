import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import RootLayout, { viewport } from './layout';

it('renders the Vietnamese app shell and lets the mobile layout use safe-area insets', () => {
  const html = renderToStaticMarkup(
    <RootLayout>
      <main>Camera trực tiếp</main>
    </RootLayout>,
  );
  expect(html).toContain('<html lang="vi">');
  expect(html).toContain('<main>Camera trực tiếp</main>');
  expect(viewport).toMatchObject({ width: 'device-width', initialScale: 1, viewportFit: 'cover' });
});
