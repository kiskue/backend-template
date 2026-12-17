import { defineNotification } from '../notifications/define.js';

/** What customers hear about an order. A tap opens the order. See docs/mobile-app.md for making your own. */
const order = { category: 'orders', screen: 'order' } as const;
interface Money {
  total: string;
}

export const orderPlaced = defineNotification<Money>({
  ...order,
  en: {
    title: 'Order received',
    push: 'Thank you. Tap to see your order.',
    inbox: ({ total }) => `We received your order for ${total}. It is waiting for your payment.`,
  },
  fil: {
    title: 'Natanggap ang order mo',
    push: 'Salamat. I-tap para makita ang order mo.',
    inbox: ({ total }) => `Natanggap namin ang order mo na ${total}. Hinihintay na lang ang bayad mo.`,
  },
});

export const orderPaid = defineNotification<Money>({
  ...order,
  en: {
    title: 'Payment received',
    push: 'Your order is paid. Tap to see it.',
    inbox: ({ total }) => `We received your payment of ${total}. Thank you.`,
  },
  fil: {
    title: 'Natanggap ang bayad mo',
    push: 'Bayad na ang order mo. I-tap para makita ito.',
    inbox: ({ total }) => `Natanggap namin ang bayad mo na ${total}. Salamat.`,
  },
});

export const orderRefunded = defineNotification<Money>({
  ...order,
  en: {
    title: 'Refund sent',
    push: 'Your order was refunded. Tap to see it.',
    inbox: ({ total }) => `We sent back ${total}. It can take some days until you see it in your account.`,
  },
  fil: {
    title: 'Ibinalik ang bayad mo',
    push: 'Na-refund ang order mo. I-tap para makita ito.',
    inbox: ({ total }) =>
      `Ibinalik namin ang ${total}. Maaaring abutin ng ilang araw bago mo ito makita sa account mo.`,
  },
});
