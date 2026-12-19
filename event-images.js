const imageUrl = (photo, width) =>
  `https://images.unsplash.com/${photo}?auto=format&fit=crop&crop=entropy&w=${width}&h=${Math.round(width * 9 / 16)}&q=78`;

function photo(photo, page, alt, photographer) {
  const widths = [400, 800, 1200];
  return {
    src: imageUrl(photo, 800),
    srcSet: widths.map(width => `${imageUrl(photo, width)} ${width}w`).join(', '),
    sourceUrl: `https://unsplash.com/photos/${page}`,
    alt,
    photographer
  };
}

const photos = {
  hackathon: photo('photo-1522071820081-009f0129c71c', 'group-of-people-using-laptop-computer-QckxruozjRg', 'A team collaborating around a laptop', 'Annie Spratt'),
  technology: photo('photo-1555066931-4365d14bab8c', 'turned-on-macbook-pro-wit-programming-codes-display-f77Bh3inUpE', 'A laptop displaying programming code', 'Arnold Francisca'),
  workshop: photo('photo-1557734864-c78b6dfef1b1', 'men-and-women-gathered-around-a-table-QiIxg_q2vh0', 'People gathered around a table for a workshop', 'Zainul Yasni'),
  cultural: photo('photo-1463592177119-bab2a00f3ccb', 'three-woman-performing-traditional-dance-_HzlOHmboSk', 'Performers presenting a traditional dance', 'Pavan Gupta'),
  sports: photo('photo-1598880513655-d1c6d4b2dfbf', 'group-of-people-playing-soccer-on-green-grass-field-during-daytime-zXn5qinCDKg', 'A team playing soccer on a field', 'Lars Bo Nielsen'),
  entrepreneurship: photo('photo-1557804506-669a67965ba0', 'three-men-sitting-while-using-laptops-and-watching-man-beside-whiteboard-wD1LRb9OeEo', 'A team discussing ideas beside a whiteboard', 'Austin Distel'),
  research: photo('photo-1766297247924-6638d54e7c89', 'two-scientists-working-on-computers-in-a-laboratory-XLQuTdktpa8', 'Scientists working at computers in a laboratory', 'Chidera Faustina Okeke'),
  community: photo('photo-1549057446-9f5c6ac91a04', 'three-men-and-laughing-two-women-walking-side-by-side-jCEpN62oWL4', 'A group of friends walking together', 'Eliott Reyna')
};

const fallbacks = {
  hackathon: 'technology',
  technology: 'hackathon',
  workshop: 'entrepreneurship',
  cultural: 'community',
  sports: 'community',
  entrepreneurship: 'workshop',
  research: 'technology',
  community: 'cultural'
};

const categoryRules = [
  ['hackathon', /\bhackathon\b/],
  ['cultural', /\b(cultural|culture|festival|music|concert|dance|performance|stage)\b/],
  ['sports', /\b(sports?|athletics|football|soccer|basketball|volleyball|cricket)\b/],
  ['research', /\b(research|laboratory|lab|science|experiment)\b/],
  ['entrepreneurship', /\b(entrepreneurship|entrepreneur|startup|start-up|business|competition|pitch)\b/],
  ['workshop', /\b(workshop|training|hands-on|practical|design)\b/],
  ['technology', /\b(technology|tech|coding|programming|computer|developer|software)\b/],
  ['community', /\b(community|campus|student|club|volunteer|meetup|open source)\b/]
];

export function eventImageFor(event = {}) {
  const category = String(event.category || '').toLowerCase();
  const details = [event.title, event.shortTitle, event.tagline, event.club]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  const match = text => categoryRules.find(([, pattern]) => pattern.test(text))?.[0];
  const key = match(category) || match(details) || 'community';

  return {key, ...photos[key], fallback: photos[fallbacks[key]]};
}
