'use client';
import { useCartCount, useShop } from './shop';

export function ShopNav({ path }: { path: string }) {
  const { s } = useShop();
  const count = useCartCount();
  const links = [['/', s.products], ['/services', s.services], ['/cart', s.cart], ['/account', s.account]];
  const current = (href: string) => (href === '/' ? path === '/' || path.startsWith('/product/') : path === href || path.startsWith(`${href}/`));
  return (
    <nav className="shop-nav">
      {links.map(([href, label]) => (
        <a key={href} href={href} aria-current={current(href) ? 'page' : undefined}>
          {label}{href === '/cart' && count > 0 && <b className="count"><bdi>{count}</bdi></b>}
        </a>
      ))}
    </nav>
  );
}
