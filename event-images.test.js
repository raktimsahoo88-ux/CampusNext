import test from 'node:test';
import assert from 'node:assert/strict';
import {eventImageFor} from './event-images.js';

test('event category and title select matching, distinct Unsplash photographs', () => {
  const cases = [
    [{category: 'Hackathon'}, 'hackathon'],
    [{category: 'Technology'}, 'technology'],
    [{category: 'Workshop'}, 'workshop'],
    [{category: 'Cultural festival'}, 'cultural'],
    [{category: 'Sports'}, 'sports'],
    [{category: 'Competition'}, 'entrepreneurship'],
    [{category: 'Research'}, 'research'],
    [{category: 'Community'}, 'community']
  ];
  const selected = cases.map(([event, key]) => {
    const image = eventImageFor(event);
    assert.equal(image.key, key);
    assert.ok(image.src.startsWith('https://images.unsplash.com/'));
    assert.ok(image.sourceUrl.startsWith('https://unsplash.com/photos/'));
    assert.notEqual(image.src, image.fallback.src);
    return image.src;
  });

  assert.equal(new Set(selected).size, selected.length);
  assert.equal(eventImageFor({category: 'Opportunity', title: 'Campus coding meetup'}).key, 'technology');
});
