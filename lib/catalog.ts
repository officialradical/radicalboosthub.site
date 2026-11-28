// Server-side copy of the storefront price list (GH₵ per 1,000).
// Prices are always recalculated here so a customer can't change the price in their browser.
// Keep in sync with the `platforms` list in public/index.html.
export const catalog: Record<string, Record<string, number>> = {
  TikTok: { Followers: 80, Likes: 30, Views: 10, Saves: 25, Shares: 15 },
  Instagram: { Followers: 60, Likes: 20, Views: 10 },
  YouTube: { Subscribers: 200, Likes: 100, Views: 80 },
  Facebook: { "Page followers": 70, "Post likes": 70, "Video views": 70, "Post reactions": 70 },
  Telegram: { "Channel members": 70, "Post views": 70, "Group members": 70 },
  WhatsApp: { "Channel followers": 70, "Status views": 70 },
  "Other services": { "General promotion": 70 },
};

export const serviceKey = (platform: string, service: string) => `${platform}|${service}`;

export const allServiceKeys = () =>
  Object.entries(catalog).flatMap(([p, services]) =>
    Object.entries(services).map(([s, rate]) => ({ key: serviceKey(p, s), platform: p, service: s, rate })),
  );
