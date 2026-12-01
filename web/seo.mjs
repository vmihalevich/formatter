/* web/seo.mjs — everything that describes a page to a machine.
 *
 * Node 24, plain ESM, no dependencies. The build calls headTags() once per page
 * per language and drops the result into the <!--SEO--> placeholder; the rest is
 * called once to write sitemap.xml, robots.txt and the two llms files.
 *
 * Two rules hold this file together:
 *   - every user-visible string comes from `dict`, so the German page reads
 *     German. Only structure — URLs, @type names, category codes — is literal;
 *   - everything that reaches markup goes through esc() or JSON.stringify().
 *
 * public/robots.txt is exactly what robotsTxt() returns; public/llms.txt and
 * public/llms-full.txt are the source those two functions read, so the prose
 * lives in one place instead of two.
 */

import { readFileSync } from 'node:fs';

export const SITE = 'https://formatter.nextwell.top';
// Every root-relative URL the build writes sits under this ('' at the root of the
// origin); src/config.mjs basePath must match.
export const BASE = new URL(SITE).pathname.replace(/\/+$/, '');

export const LANGS = ['en', 'ru', 'tr', 'pl', 'it', 'es', 'fr', 'de', 'uk', 'zh', 'ja', 'ko'];

/* OpenGraph wants a territory, not a bare language code. */
const OG_LOCALE = {
  en: 'en_US',
  ru: 'ru_RU',
  tr: 'tr_TR',
  pl: 'pl_PL',
  it: 'it_IT',
  es: 'es_ES',
  fr: 'fr_FR',
  de: 'de_DE',
  uk: 'uk_UA',
  zh: 'zh_CN',
  ja: 'ja_JP',
  ko: 'ko_KR',
};

/* Shipped from public/. The social card is a raster because no social network
 * renders an SVG preview; og.svg is the editable original beside it. */
const OG_IMAGE = { path: '/og.png', type: 'image/png', width: 1200, height: 630 };

/* The browser paints its own chrome — an address bar on a phone, the strip
 * around a standalone window — with theme-color, and it looks wrong the moment
 * it stops matching the page. Copying the two values here is how they drifted
 * once already, so they are read out of the stylesheet that owns them. */
const THEME_COLOR = readThemeColors();

function readThemeColors() {
  const css = readFileSync(new URL('./assets/tokens.css', import.meta.url), 'utf8');
  // The first --bg is the light block on bare :root; the one after the dark
  // selector is its counterpart. Anything more clever would be a parser.
  const light = /:root\s*\{[^}]*?--bg:\s*(#[0-9a-f]{3,8})/i.exec(css);
  const darkBlock = css.slice(css.indexOf("[data-theme='dark']"));
  const dark = /--bg:\s*(#[0-9a-f]{3,8})/i.exec(darkBlock);
  if (!light || !dark) {
    throw new Error('seo.mjs: could not read --bg from tokens.css');
  }
  return { light: light[1], dark: dark[1] };
}

const PUBLIC_DIR = new URL('../public/', import.meta.url);

// ---------------------------------------------------------------- small tools

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape for both text nodes and quoted attribute values. */
function esc(value) {
  return String(value).replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

/**
 * Read a dotted key out of a dictionary. A missing key is a build error, never
 * a silent fall back to English.
 */
function t(dict, path) {
  const value = path.split('.').reduce((node, key) => (node == null ? undefined : node[key]), dict);
  if (typeof value !== 'string' || value === '') {
    throw new Error(`seo: missing translation for "${path}"`);
  }
  return value;
}

/**
 * Serialise a JSON-LD graph into a script tag. `<`, `>` and `&` become \u
 * escapes: JSON.parse still reads them, but nothing in the data can close the
 * script element early.
 */
function jsonLdScript(graph) {
  const json = JSON.stringify(graph, null, 2).replace(
    /[<>&]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return `<script type="application/ld+json">\n${json}\n</script>`;
}

function readPublic(name) {
  return readFileSync(new URL(name, PUBLIC_DIR), 'utf8');
}

// ---------------------------------------------------------------------- URLs

/** English lives at the root, never at /en/. */
function pagePath(page, lang) {
  const prefix = lang === 'en' ? '/' : `/${lang}/`;
  return page === 'docs' ? `${prefix}docs/` : prefix;
}

function pageUrl(page, lang) {
  return SITE + pagePath(page, lang);
}

// ----------------------------------------------------------------- head tags

/**
 * Every tag the <head> needs to describe one page in one language.
 *
 * @param {{ page: 'app' | 'docs', lang: string, dict: object }} input
 * @returns {string} head markup, one tag per line
 */
export function headTags({ page, lang, dict }) {
  if (page !== 'app' && page !== 'docs') throw new Error(`seo: unknown page "${page}"`);
  if (!LANGS.includes(lang)) throw new Error(`seo: unknown language "${lang}"`);
  if (!dict) throw new Error('seo: no dictionary given');

  const url = pageUrl(page, lang);
  const title = t(dict, `meta.${page}.title`);
  const description = t(dict, `meta.${page}.description`);
  const siteName = t(dict, 'site.name');
  const imageAlt = t(dict, 'site.tagline');

  const lines = [
    `<title>${esc(title)}</title>`,
    `<meta name="description" content="${esc(description)}">`,
    '<meta name="robots" content="index,follow,max-image-preview:large">',
    '',
    ...alternateLinks(page),
    '',
    ...openGraphTags({ page, lang, url, title, description, siteName, imageAlt }),
    '',
    ...twitterTags({ title, description, imageAlt }),
    '',
    ...iconTags(),
    '',
    jsonLdScript(structuredData({ page, lang, dict, url, title, description })),
  ];

  // Two spaces of indent for every line after the first, which inherits the
  // indentation of the <!--SEO--> placeholder. Blank spacers stay blank.
  return lines.join('\n  ').replace(/^ +$/gm, '');
}

/** All twelve languages plus x-default, which points at the English page. */
function alternateLinks(page) {
  const links = LANGS.map(
    (code) => `<link rel="alternate" hreflang="${code}" href="${esc(pageUrl(page, code))}">`,
  );
  links.push(`<link rel="alternate" hreflang="x-default" href="${esc(pageUrl(page, 'en'))}">`);
  return links;
}

function openGraphTags({ page, lang, url, title, description, siteName, imageAlt }) {
  const tags = [
    `<meta property="og:type" content="${page === 'docs' ? 'article' : 'website'}">`,
    `<meta property="og:site_name" content="${esc(siteName)}">`,
    `<meta property="og:title" content="${esc(title)}">`,
    `<meta property="og:description" content="${esc(description)}">`,
    `<meta property="og:url" content="${esc(url)}">`,
    `<meta property="og:locale" content="${OG_LOCALE[lang]}">`,
  ];

  for (const code of LANGS) {
    if (code === lang) continue;
    tags.push(`<meta property="og:locale:alternate" content="${OG_LOCALE[code]}">`);
  }

  tags.push(
    `<meta property="og:image" content="${SITE}${OG_IMAGE.path}">`,
    `<meta property="og:image:type" content="${OG_IMAGE.type}">`,
    `<meta property="og:image:width" content="${OG_IMAGE.width}">`,
    `<meta property="og:image:height" content="${OG_IMAGE.height}">`,
    `<meta property="og:image:alt" content="${esc(imageAlt)}">`,
  );

  return tags;
}

function twitterTags({ title, description, imageAlt }) {
  return [
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:title" content="${esc(title)}">`,
    `<meta name="twitter:description" content="${esc(description)}">`,
    `<meta name="twitter:image" content="${SITE}${OG_IMAGE.path}">`,
    `<meta name="twitter:image:alt" content="${esc(imageAlt)}">`,
  ];
}

function iconTags() {
  return [
    '<link rel="icon" href="/favicon.svg" type="image/svg+xml">',
    // Safari does not take an SVG here, so this one icon is a raster.
    '<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">',
    '<link rel="manifest" href="/site.webmanifest">',
    `<meta name="theme-color" media="(prefers-color-scheme: light)" content="${THEME_COLOR.light}">`,
    `<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${THEME_COLOR.dark}">`,
  ];
}

// --------------------------------------------------------------- JSON-LD

/**
 * The @ids of every node either page can mention. Keeping them in one place is
 * what stops the graph drifting into a pile of unconnected nodes: a reference
 * and the node it points at are written from the same expression.
 *
 * Site-wide entities hang off the origin, page-scoped ones off the page URL,
 * which is already per language — so the German #webpage and the English one
 * are different entities, as they should be.
 */
function graphIds({ lang, url }) {
  return {
    website: `${SITE}/#website`,
    publisher: `${SITE}/#publisher`,
    logo: `${SITE}/#logo`,
    image: `${SITE}/#og-image`,
    webPage: `${url}#webpage`,
    breadcrumb: `${url}#breadcrumb`,
    faq: `${url}#faq`,
    howTo: `${url}#howto`,
    // Cross-page: on the tool page `app` is this page and `article` is the
    // docs page in the same language; on the docs page it is the other way
    // round. Whichever of the two is not the current page is written out as a
    // small node rather than left as a bare reference, so nothing dangles.
    app: `${pageUrl('app', lang)}#app`,
    article: `${pageUrl('docs', lang)}#article`,
  };
}

/**
 * One graph per page, in one language.
 *
 * Both pages carry the site, its publisher, the two images, the page itself and
 * a breadcrumb. The tool page adds the application, the three steps of using it
 * and its questions; the docs page adds the article and the same five questions
 * under a different @id, because one section on two pages is two sections.
 */
function structuredData({ page, lang, dict, url, title, description }) {
  const ids = graphIds({ lang, url });
  const siteName = t(dict, 'site.name');
  const tagline = t(dict, 'site.tagline');

  const graph = [
    {
      '@type': 'WebSite',
      '@id': ids.website,
      url: `${SITE}/`,
      name: siteName,
      description: tagline,
      // The site really is published in all twelve languages. The page nodes
      // below each carry the one language they are actually written in.
      inLanguage: LANGS,
      publisher: { '@id': ids.publisher },
    },
    {
      '@type': 'Organization',
      '@id': ids.publisher,
      name: siteName,
      url: `${SITE}/`,
      logo: { '@id': ids.logo },
      image: { '@id': ids.logo },
    },
    {
      '@type': 'ImageObject',
      '@id': ids.logo,
      url: `${SITE}/icon.svg`,
      contentUrl: `${SITE}/icon.svg`,
      encodingFormat: 'image/svg+xml',
      // The dimensions public/icon.svg actually declares.
      width: 512,
      height: 512,
      caption: siteName,
    },
    {
      '@type': 'ImageObject',
      '@id': ids.image,
      url: `${SITE}${OG_IMAGE.path}`,
      contentUrl: `${SITE}${OG_IMAGE.path}`,
      encodingFormat: OG_IMAGE.type,
      width: OG_IMAGE.width,
      height: OG_IMAGE.height,
      // The caption is in this page's language; the card itself is one fixed
      // image with English lettering baked in, so it gets no inLanguage.
      caption: tagline,
    },
    webPage({ page, lang, url, title, description, ids }),
    breadcrumbList({ page, lang, dict, url, ids }),
  ];

  if (page === 'app') {
    graph.push(
      softwareApplication({ dict, lang, url, description, siteName, ids }),
      howTo({ dict, lang, ids }),
      faqPage({ dict, lang, page, ids }),
    );
  } else {
    graph.push(
      techArticle({ dict, lang, url, title, description, siteName, ids }),
      faqPage({ dict, lang, page, ids }),
    );
  }

  return { '@context': 'https://schema.org', '@graph': graph };
}

/**
 * The page as a page: the node every other per-language node hangs off. Its
 * mainEntity is what the page is for — the application on one, the article on
 * the other — and both of those are defined further down the same graph.
 */
function webPage({ page, lang, url, title, description, ids }) {
  return {
    '@type': 'WebPage',
    '@id': ids.webPage,
    url,
    name: title,
    description,
    inLanguage: lang,
    isPartOf: { '@id': ids.website },
    breadcrumb: { '@id': ids.breadcrumb },
    primaryImageOfPage: { '@id': ids.image },
    mainEntity: { '@id': page === 'app' ? ids.app : ids.article },
    publisher: { '@id': ids.publisher },
  };
}

function breadcrumbList({ page, lang, dict, url, ids }) {
  const items = [
    { '@type': 'ListItem', position: 1, name: t(dict, 'nav.app'), item: pageUrl('app', lang) },
  ];

  if (page === 'docs') {
    items.push({ '@type': 'ListItem', position: 2, name: t(dict, 'nav.docsLong'), item: url });
  }

  // `item` stays a plain URL rather than an @id reference: the tool page's
  // #webpage node does not exist in the docs page's graph, and a reference to
  // a node that is not there is worse than the URL it would have replaced.
  return { '@type': 'BreadcrumbList', '@id': ids.breadcrumb, itemListElement: items };
}

function softwareApplication({ dict, lang, url, description, siteName, ids }) {
  const languages = [
    t(dict, 'app.language.css'),
    t(dict, 'app.language.js'),
    t(dict, 'app.language.html'),
  ].join(', ');

  return {
    '@type': ['SoftwareApplication', 'WebApplication'],
    '@id': ids.app,
    name: siteName,
    url,
    description,
    applicationCategory: 'DeveloperApplication',
    // The niche inside DeveloperApplication, in the page's language — a
    // subcategory is a label a machine may show, so it comes from the dict.
    applicationSubCategory: t(dict, 'site.tagline'),
    // Three capability statements in the same class as operatingSystem: read by
    // machines, never shown to a visitor, so they stay literal instead of
    // becoming translation keys. All three are true — the tool needs scripting,
    // it runs in any browser, and it asks the browser for nothing at all: no
    // camera, no clipboard grant, no storage, no notifications.
    operatingSystem: 'Any',
    browserRequirements: 'Requires JavaScript',
    permissions: 'none',
    isAccessibleForFree: true,
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD',
      availability: 'https://schema.org/InStock',
    },
    // What the page under the tool now claims, in the page's own words: the two
    // operations with the languages they cover, then the four feature cards.
    featureList: [
      `${t(dict, 'app.mode.minify')}: ${languages}`,
      `${t(dict, 'app.mode.beautify')}: ${languages}`,
      t(dict, 'home.f1Title'),
      t(dict, 'home.f2Title'),
      t(dict, 'home.f3Title'),
      t(dict, 'home.f4Title'),
    ],
    // The docs page in this language, written out rather than referenced: on
    // the tool page nothing else in the graph defines that node.
    softwareHelp: {
      '@type': 'TechArticle',
      '@id': ids.article,
      name: t(dict, 'docs.title'),
      url: pageUrl('docs', lang),
      inLanguage: lang,
    },
    // The application is available in twelve languages; this description of it
    // is in one, and the WebPage above is where that is recorded.
    inLanguage: LANGS,
    isPartOf: { '@id': ids.website },
    mainEntityOfPage: { '@id': ids.webPage },
    publisher: { '@id': ids.publisher },
  };
}

/**
 * Using the tool really is three steps, and every word of them is a string the
 * page already shows: the input pane with its placeholder, the "what to do"
 * legend with the sentence the second feature card makes of that choice, and
 * the run button with what the output pane offers afterwards. Nothing here was
 * written for a crawler — if it had been, it would not be here.
 */
function howTo({ dict, lang, ids }) {
  const steps = [
    { name: t(dict, 'app.input.label'), text: t(dict, 'app.input.placeholder') },
    { name: t(dict, 'app.mode.label'), text: t(dict, 'home.f2Text') },
    {
      name: `${t(dict, 'app.run.minify')} / ${t(dict, 'app.run.beautify')}`,
      text: `${t(dict, 'app.output.placeholder')} ${t(dict, 'app.output.copy')} / ${t(dict, 'app.output.download')}`,
    },
  ];

  return {
    '@type': 'HowTo',
    '@id': ids.howTo,
    name: t(dict, 'app.h1'),
    description: t(dict, 'app.lead'),
    inLanguage: lang,
    isPartOf: { '@id': ids.website },
    mainEntityOfPage: { '@id': ids.webPage },
    about: { '@id': ids.app },
    step: steps.map((step, index) => ({
      '@type': 'HowToStep',
      position: index + 1,
      name: step.name,
      text: step.text,
    })),
  };
}

function techArticle({ dict, lang, url, title, description, siteName, ids }) {
  return {
    '@type': 'TechArticle',
    '@id': ids.article,
    headline: t(dict, 'docs.title'),
    name: title,
    description,
    url,
    inLanguage: lang,
    image: { '@id': ids.image },
    // The tool page in this language, written out for the same reason
    // softwareHelp is written out on the other page.
    about: {
      '@type': ['SoftwareApplication', 'WebApplication'],
      '@id': ids.app,
      name: siteName,
      url: pageUrl('app', lang),
      applicationCategory: 'DeveloperApplication',
    },
    isPartOf: { '@id': ids.website },
    mainEntityOfPage: { '@id': ids.webPage },
    publisher: { '@id': ids.publisher },
  };
}

/**
 * The same five questions stand on both pages, under the heading each page
 * gives them. They are two sections, not one entity claimed twice, so the @id
 * is the page's own — `/#faq` and `/docs/#faq` never collide — and each one
 * says which page it is part of.
 *
 * The Question and Answer nodes carry no @id and no inLanguage of their own:
 * they are not addressable on their own, and the FAQPage around them already
 * says what language they are in.
 */
function faqPage({ dict, lang, page, ids }) {
  const questions = [1, 2, 3, 4, 5].map((n) => ({
    '@type': 'Question',
    name: t(dict, `docs.faq.q${n}`),
    acceptedAnswer: { '@type': 'Answer', text: t(dict, `docs.faq.a${n}`) },
  }));

  return {
    '@type': 'FAQPage',
    '@id': ids.faq,
    name: t(dict, page === 'app' ? 'home.faqTitle' : 'docs.faq.title'),
    inLanguage: lang,
    isPartOf: { '@id': ids.webPage },
    publisher: { '@id': ids.publisher },
    mainEntity: questions,
  };
}

// ------------------------------------------------------------- site-wide files

/** All 24 URLs, each listing every translation of itself. */
export function sitemapXml() {
  const entries = [];

  for (const page of ['app', 'docs']) {
    for (const lang of LANGS) {
      const alternates = LANGS.map(
        (code) =>
          `    <xhtml:link rel="alternate" hreflang="${code}" href="${esc(pageUrl(page, code))}"/>`,
      );
      alternates.push(
        `    <xhtml:link rel="alternate" hreflang="x-default" href="${esc(pageUrl(page, 'en'))}"/>`,
      );

      entries.push(
        ['  <url>', `    <loc>${esc(pageUrl(page, lang))}</loc>`, ...alternates, '  </url>'].join(
          '\n',
        ),
      );
    }
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"',
    '        xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    ...entries,
    '</urlset>',
    '',
  ].join('\n');
}

/** Nothing here is private, so nothing is disallowed. */
export function robotsTxt() {
  return [
    'User-agent: *',
    'Allow: /',
    '',
    `Sitemap: ${SITE}/sitemap.xml`,
    '',
  ].join('\n');
}

/** The short brief for a model with one screen of context. */
export function llmsTxt() {
  return readPublic('llms.txt');
}

/** The whole API contract, as public documentation. */
export function llmsFullTxt() {
  return readPublic('llms-full.txt');
}
