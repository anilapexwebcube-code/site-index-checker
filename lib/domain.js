// Registrable-domain helpers ("blog.example.co.uk" -> "example.co.uk") without shipping the
// full Public Suffix List: common two-level ccTLD suffixes plus popular hosted platforms.

const SECOND_LEVEL = new Set(
  `co.uk org.uk me.uk ltd.uk plc.uk net.uk ac.uk gov.uk sch.uk
  co.in net.in org.in firm.in gen.in ind.in ac.in edu.in res.in gov.in
  com.au net.au org.au edu.au gov.au id.au asn.au
  co.nz org.nz net.nz ac.nz govt.nz geek.nz
  co.za org.za web.za net.za gov.za ac.za
  com.br net.br org.br gov.br edu.br
  com.mx org.mx gob.mx edu.mx net.mx
  co.jp ne.jp or.jp ac.jp go.jp
  com.sg org.sg edu.sg gov.sg net.sg
  com.my org.my net.my edu.my gov.my
  com.pk org.pk net.pk edu.pk gov.pk
  com.ng org.ng gov.ng edu.ng
  com.bd org.bd net.bd edu.bd gov.bd
  com.ph org.ph net.ph edu.ph gov.ph
  co.id or.id ac.id go.id web.id my.id
  com.tr org.tr net.tr edu.tr gov.tr
  com.cn net.cn org.cn gov.cn edu.cn
  com.hk org.hk net.hk edu.hk gov.hk
  com.tw org.tw net.tw edu.tw idv.tw
  co.kr or.kr ne.kr ac.kr go.kr
  com.ar org.ar net.ar gob.ar edu.ar
  com.co org.co net.co edu.co gov.co
  com.vn net.vn org.vn edu.vn gov.vn
  co.th or.th ac.th go.th in.th
  com.eg org.eg edu.eg gov.eg
  com.sa org.sa net.sa edu.sa gov.sa
  co.ke or.ke ac.ke go.ke
  com.ua org.ua net.ua
  co.il org.il ac.il gov.il
  com.pe org.pe net.pe gob.pe
  com.ve com.ec com.uy com.py com.bo com.do com.gt com.sv com.hn com.ni com.pa com.jm
  com.np org.np com.lk org.lk com.mm com.kh com.af com.qa com.kw com.om com.bh com.lb com.jo
  com.gh co.tz co.ug co.zw co.zm com.et
  co.at or.at com.pl net.pl org.pl com.es org.es com.pt com.gr com.cy com.mt`.split(/\s+/)
);

// Free hosting platforms: each subdomain is its own site and has no registration of its own.
const PLATFORMS = new Set(
  `blogspot.com wordpress.com github.io netlify.app vercel.app herokuapp.com pages.dev web.app
  firebaseapp.com wixsite.com weebly.com tumblr.com substack.com medium.com webflow.io
  squarespace.com jimdosite.com godaddysites.com site123.me strikingly.com carrd.co`.split(/\s+/)
);

/** "www.Blog.Example.co.uk" -> "example.co.uk"; hosted platforms keep their subdomain. */
export function registrableDomain(host) {
  const parts = String(host || '').toLowerCase().replace(/\.$/, '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const last2 = parts.slice(-2).join('.');
  if (PLATFORMS.has(last2)) return parts.slice(-3).join('.');
  return parts.slice(SECOND_LEVEL.has(last2) ? -3 : -2).join('.');
}

/** True for sites hosted on a shared platform (no domain expiry to check). */
export function isPlatformSite(host) {
  const parts = String(host || '').toLowerCase().split('.');
  return parts.length > 2 && PLATFORMS.has(parts.slice(-2).join('.'));
}

export const tldOf = (domain) => String(domain).split('.').pop();

/** Host without a leading www. */
export const bareHost = (host) => String(host || '').toLowerCase().replace(/^www\d{0,3}\./, '');
