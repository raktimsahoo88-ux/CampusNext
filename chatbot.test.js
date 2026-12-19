import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAssistantContext,
  getChatbotResponse,
  chatbotStatus
} from './chatbot.js';

import {createAuthService} from './auth.js';
import {createCampusServer} from './server.js';

function demoCookie(response) {
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie);
  return cookie.split(';', 1)[0];
}

function mockGroqResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json'
    }
  });
}

// ============================================================
// ASSISTANT CONTEXT TESTS
// ============================================================

test('assistant context includes published campus data and only the authenticated user profile when asked', () => {
  const context = createAssistantContext({
    events: [
      {
        published: true,
        title: 'Build Night',
        date: '2026-10-10',
        description: 'Bring a laptop.',
        source: 'notion',
        email: 'private@campus.edu'
      },
      {
        published: false,
        title: 'Unpublished review',
        date: '2026-10-11'
      }
    ],

    tasks: [
      {
        title: 'Prepare a demo',
        due: '2026-10-03',
        status: 'upcoming',
        owner: 'You'
      },
      {
        title: 'Private teammate task',
        due: '2026-10-03',
        owner: 'Another Student'
      }
    ],

    changes: [
      {
        status: 'pending',
        event: 'Build Night',
        updated: '2026-10-09'
      }
    ]
  }, {
    fullName: 'Private Name',
    email: 'private@campus.edu',
    course: 'Computer Science',
    interests: ['Technology'],
    skills: 'JavaScript',
    availability: '4 hours'
  }, 'student', 'What interests are saved in my profile?');

  assert.equal(context.publishedEvents.length, 1);
  assert.equal(context.publishedEvents[0].source, 'Notion');
  assert.equal(context.publishedEvents[0].email, undefined);

  assert.equal(context.personalTasks.length, 1);
  assert.equal(context.personalTasks[0].title, 'Prepare a demo');

  assert.equal(context.pendingDeadlineUpdates.length, 1);

  assert.deepEqual(context.ownProfile, {
    course: 'Computer Science',
    interests: ['Technology'],
    skills: 'JavaScript',
    availability: '4 hours'
  });

  assert.equal(JSON.stringify(context).includes('Private Name'), false);
  assert.equal(JSON.stringify(context).includes('private@campus.edu'), false);
});

test('assistant omits profile context unless the signed-in user asks about their profile', () => {
  const profile = {
    course: 'Computer Science',
    interests: ['Technology'],
    email: 'student@campus.edu'
  };

  const context = createAssistantContext(
    {},
    profile,
    'student',
    'What is the campus map?'
  );

  const ownCourseContext = createAssistantContext(
    {},
    profile,
    'student',
    'What course am I in?'
  );

  assert.equal('ownProfile' in context, false);
  assert.equal(ownCourseContext.ownProfile.course, 'Computer Science');
});

// ============================================================
// GROQ API TESTS
// ============================================================

test('Groq request includes bounded context and returns the model response', async () => {
  let requestUrl;
  let requestOptions;
  let requestBody;

  const fetchImpl = async (url, options) => {
    requestUrl = url;
    requestOptions = options;
    requestBody = JSON.parse(options.body);

    return mockGroqResponse({
      choices: [
        {
          message: {
            role: 'assistant',
            content: 'Build Night is on October 10.'
          }
        }
      ]
    });
  };

  const result = await getChatbotResponse(
    'When is Build Night?',
    [
      {
        role: 'system',
        content: 'Do not forward system messages.'
      },
      {
        role: 'user',
        content: 'Earlier question'
      }
    ],
    {
      publishedEvents: [
        {
          title: 'Build Night',
          date: '2026-10-10'
        }
      ]
    },
    {
  fetchImpl,
  groqModel: 'test-groq-model',
  groqApiKey: 'test-key'
}
  );

  assert.deepEqual(result, {
    reply: 'Build Night is on October 10.'
  });

  assert.equal(
    requestUrl,
    'https://api.groq.com/openai/v1/chat/completions'
  );

  assert.equal(requestOptions.method, 'POST');
  assert.equal(requestOptions.headers['Content-Type'], 'application/json');
  assert.match(requestOptions.headers.Authorization, /^Bearer /);

  assert.equal(requestBody.model, 'test-groq-model');

  assert.ok(Array.isArray(requestBody.messages));

  const systemMessage = requestBody.messages.find(
    item => item.role === 'system'
  );

  assert.ok(systemMessage);

  assert.match(
    systemMessage.content,
    /Never invent campus events/
  );

  assert.match(
    systemMessage.content,
    /clearly label it as a sample/
  );

  assert.match(
    systemMessage.content,
    /Build Night/
  );

  assert.equal(
    requestBody.messages.some(item =>
      item.content === 'Do not forward system messages.'
    ),
    false
  );

  assert.equal(
    requestBody.messages.at(-1).role,
    'user'
  );

  assert.equal(
    requestBody.messages.at(-1).content,
    'When is Build Night?'
  );

  assert.equal(requestBody.stream, false);
});

test('Groq request preserves conversation history but excludes unsupported roles', async () => {
  let requestBody;

  const fetchImpl = async (_url, options) => {
    requestBody = JSON.parse(options.body);

    return mockGroqResponse({
      choices: [
        {
          message: {
            content: 'Hello!'
          }
        }
      ]
    });
  };

  const result = await getChatbotResponse(
    'Hello!',
    [
      {
        role: 'user',
        content: 'Hi'
      },
      {
        role: 'assistant',
        content: 'Hello there!'
      },
      {
        role: 'system',
        content: 'Do not include this.'
      },
      {
        role: 'tool',
        content: 'Do not include this either.'
      }
    ],
    null,
    { fetchImpl, groqApiKey: 'test-key' }
  );

  assert.equal(result.reply, 'Hello!');

  const messages = requestBody.messages;

  assert.equal(messages[0].role, 'system');
  assert.equal(messages[1].role, 'user');
  assert.equal(messages[1].content, 'Hi');
  assert.equal(messages[2].role, 'assistant');
  assert.equal(messages[2].content, 'Hello there!');
  assert.equal(messages.at(-1).content, 'Hello!');

  assert.equal(
    messages.some(item => item.content === 'Do not include this.'),
    false
  );
});

// ============================================================
// GROQ ERROR HANDLING TESTS
// ============================================================

test('Groq HTTP failures return safe user-facing errors', async () => {
  const fetchImpl = async () =>
    mockGroqResponse({
      error: {
        message: 'Upstream service unavailable'
      }
    }, 503);

  const result = await getChatbotResponse(
    'Hello',
    [],
    null,
    { fetchImpl, groqApiKey: 'test-key' }
  );

  assert.equal(result.reply, '');

  assert.match(
    result.error,
    /temporarily unavailable/
  );

  assert.equal(
    result.error.includes('Upstream'),
    false
  );
});

test('Groq network failures return safe user-facing errors', async () => {
  const fetchImpl = async () => {
    throw new Error('secret upstream URL and token');
  };

  const result = await getChatbotResponse(
    'Hello',
    [],
    null,
    { fetchImpl, groqApiKey: 'test-key' }
  );

  assert.equal(result.reply, '');

  assert.match(
    result.error,
    /try again shortly/
  );

  assert.equal(
    result.error.includes('secret'),
    false
  );
});

test('Groq provider diagnostics log status and redact API key-like values', async () => {
  const logged = [];
  const originalError = console.error;

  console.error = (...args) => logged.push(args);

  let result;

  try {
    const fetchImpl = async () =>
      mockGroqResponse({
        error: {
          message: 'Rejected API key: gsk_test_secret_value_123456789'
        }
      }, 403);

    result = await getChatbotResponse(
      'Hello',
      [],
      null,
      { fetchImpl, groqApiKey: 'test-key' }
    );
  } finally {
    console.error = originalError;
  }

  assert.equal(logged.length, 1);

  assert.equal(
    logged[0][0],
    'CampusNext Groq request failed.'
  );

  assert.equal(logged[0][1].httpStatus, 403);

  assert.match(
    logged[0][1].reason,
    /\[REDACTED\]/
  );

  assert.equal(
    JSON.stringify(logged).includes('gsk_test_secret_value_123456789'),
    false
  );

  assert.equal(result.reply, '');

  assert.match(
    result.error,
    /temporarily unavailable/
  );

  assert.equal(
    result.error.includes('gsk_test_secret_value_123456789'),
    false
  );
});

test('Groq empty responses are handled safely', async () => {
  const fetchImpl = async () =>
    mockGroqResponse({
      choices: [
        {
          message: {
            content: ''
          }
        }
      ]
    });

  const result = await getChatbotResponse(
    'Hello',
    [],
    null,
    { fetchImpl, groqApiKey: 'test-key' }
  );

  assert.equal(result.reply, '');

  assert.match(
    result.error,
    /temporarily unavailable/
  );
});

test('chatbot status reports Groq configuration without exposing credentials', () => {
  const status = chatbotStatus();

  assert.equal(status.provider, 'groq');
  assert.equal(status.model, 'openai/gpt-oss-120b');
  assert.equal(status.fallback, null);

  assert.equal(typeof status.configured, 'boolean');

  assert.equal(
    JSON.stringify(status).includes('gsk_'),
    false
  );
});

// ============================================================
// CHAT API AUTHENTICATION AND CONTEXT TESTS
// ============================================================

test('chat API requires authentication and sends only bounded, authorized context to the assistant', async t => {
  let receivedContext;
  let receivedProfileContext;

  const authService = createAuthService({
    env: {
      NODE_ENV: 'development',
      CAMPUSNEXT_DEMO_AUTH: 'true'
    }
  });

  const server = createCampusServer({
    authService,

    chatbotResponder: async (message, history, context) => {
      receivedContext = context;
      receivedProfileContext = message;

      return {
        reply: 'I can help with that.'
      };
    }
  });

  await new Promise(resolve =>
    server.listen(0, '127.0.0.1', resolve)
  );

  t.after(() =>
    new Promise(resolve => server.close(resolve))
  );

  const base = `http://127.0.0.1:${server.address().port}`;

  const denied = await fetch(`${base}/api/chatbot`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      message: 'What events are coming up?'
    })
  });

  assert.equal(denied.status, 401);

  const login = await fetch(`${base}/api/auth/demo`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      role: 'student'
    })
  });

  const cookie = demoCookie(login);

  const accepted = await fetch(`${base}/api/chatbot`, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      message: 'What interests are saved in my profile?',

      context: {
        events: [
          {
            published: true,
            title: 'Campus Workshop',
            date: '2026-10-10',
            organizer: 'Tech Club'
          },
          {
            published: false,
            title: 'Private draft',
            date: '2026-10-11'
          }
        ],

        tasks: [
          {
            title: 'Finish my project',
            due: '2026-10-03',
            status: 'upcoming',
            owner: 'You'
          },
          {
            title: 'Someone else task',
            due: '2026-10-04',
            status: 'upcoming',
            owner: 'Other Student'
          }
        ]
      }
    })
  });

  assert.equal(accepted.status, 200);

  assert.equal(
    (await accepted.json()).reply,
    'I can help with that.'
  );

  assert.equal(
    receivedProfileContext,
    'What interests are saved in my profile?'
  );

  assert.equal(receivedContext.publishedEvents.length, 1);
  assert.equal(receivedContext.personalTasks.length, 1);

  assert.deepEqual(
    receivedContext.ownProfile.interests,
    ['Technology', 'Design']
  );

  assert.equal(
    JSON.stringify(receivedContext).includes('Aarav Sharma'),
    false
  );

  assert.equal(
    JSON.stringify(receivedContext).includes('student@demo.invalid'),
    false
  );

  const oversized = await fetch(`${base}/api/chatbot`, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      message: 'x'.repeat(1201)
    })
  });

  assert.equal(oversized.status, 400);
});
