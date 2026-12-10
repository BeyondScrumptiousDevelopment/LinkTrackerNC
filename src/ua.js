'use strict';
// Lightweight user-agent classification (no external dependency).
function parseUA(ua = '') {
  const s = ua.toLowerCase();
  let device = 'desktop';
  if (/bot|crawl|spider|slurp|facebookexternalhit|preview|curl|wget|python-requests/.test(s)) device = 'bot';
  else if (/ipad|tablet|kindle|silk|(android(?!.*mobile))/.test(s)) device = 'tablet';
  else if (/mobi|iphone|ipod|android|phone/.test(s)) device = 'mobile';

  let os = 'Other';
  if (/iphone|ipad|ipod|ios/.test(s)) os = 'iOS';
  else if (/android/.test(s)) os = 'Android';
  else if (/windows/.test(s)) os = 'Windows';
  else if (/mac os x|macintosh/.test(s)) os = 'macOS';
  else if (/cros/.test(s)) os = 'ChromeOS';
  else if (/linux/.test(s)) os = 'Linux';

  let browser = 'Other';
  if (/instagram/.test(s)) browser = 'Instagram';
  else if (/fban|fbav/.test(s)) browser = 'Facebook';
  else if (/edg\//.test(s)) browser = 'Edge';
  else if (/opr\/|opera/.test(s)) browser = 'Opera';
  else if (/samsungbrowser/.test(s)) browser = 'Samsung Internet';
  else if (/chrome|crios/.test(s)) browser = 'Chrome';
  else if (/firefox|fxios/.test(s)) browser = 'Firefox';
  else if (/safari/.test(s)) browser = 'Safari';

  return { device, os, browser };
}
module.exports = { parseUA };
