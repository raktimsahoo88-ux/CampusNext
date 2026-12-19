// AI Chatbot UI Component for CampusNext

/**
 * Initialize the chatbot UI
 * Adds chatbot button and container to the page
 */
export function initChatbot(options = {}) {
  if (typeof options.getContext === 'function') contextProvider = options.getContext;
  if (document.getElementById('chatbot-toggle') || document.getElementById('chatbot-container')) return;

  // Create chatbot HTML structure
  const chatbotHTML = `
    <button class="chatbot-button" id="chatbot-toggle" aria-label="Open chatbot">
      <svg viewBox="0 0 24 24">
        <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8zm-1-13h2v6h-2zm0 8h2v2h-2z"/>
      </svg>
    </button>

    <div class="chatbot-container" id="chatbot-container">
      <div class="chatbot-header">
        <div class="chatbot-header-content">
          <div class="chatbot-avatar">
            <svg viewBox="0 0 24 24">
              <path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H6l-2 2V4h16v12z"/>
            </svg>
          </div>
          <div class="chatbot-header-text">
            <h3>CampusNext Assistant</h3>
            <p>Campus guidance and general questions · Private to your session</p>
          </div>
        </div>
        <button class="chatbot-close" id="chatbot-close" aria-label="Close chatbot">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
            <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
          </svg>
        </button>
      </div>

      <div class="chatbot-messages" id="chatbot-messages" role="log" aria-live="polite" aria-relevant="additions text">
        <div class="chatbot-welcome">
          <h4>👋 Hello!</h4>
          <p>Ask about CampusNext or explore any topic—study help, coding, writing, general knowledge, and more. Campus-specific answers use available records.</p>
          <div class="chatbot-suggestions" aria-label="Suggested questions">
            <button type="button" data-chat-suggestion="What events are coming up?">Upcoming events</button>
            <button type="button" data-chat-suggestion="What tasks should I focus on?">My tasks</button>
            <button type="button" data-chat-suggestion="Explain a difficult concept in simple terms">Explain a concept</button>
          </div>
        </div>
      </div>

      <div class="chatbot-input-area">
        <input
          type="text"
          class="chatbot-input"
          id="chatbot-input"
          maxlength="1200"
          placeholder="Ask about campus or anything else..."
          aria-label="Chat message input"
        />
        <button class="chatbot-send-btn" id="chatbot-send" aria-label="Send message">
          <svg viewBox="0 0 24 24">
            <path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/>
          </svg>
        </button>
      </div>
    </div>
  `;

  // Append to body
  document.body.insertAdjacentHTML('beforeend', chatbotHTML);

  // Initialize event listeners
  setupEventListeners();
}

let conversationHistory = [];
let isOpen = false;
let isWaiting = false;
let conversationGeneration = 0;
let activeRequestController = null;
let contextProvider = () => ({});

export function destroyChatbot() {
  conversationGeneration++;
  activeRequestController?.abort();
  activeRequestController = null;
  conversationHistory = [];
  isOpen = false;
  isWaiting = false;
  document.getElementById('chatbot-toggle')?.remove();
  document.getElementById('chatbot-container')?.remove();
}

/**
 * Setup all event listeners for chatbot interactions
 */
function setupEventListeners() {
  const toggleBtn = document.getElementById('chatbot-toggle');
  const closeBtn = document.getElementById('chatbot-close');
  const container = document.getElementById('chatbot-container');
  const input = document.getElementById('chatbot-input');
  const sendBtn = document.getElementById('chatbot-send');
  const suggestions = document.querySelectorAll('[data-chat-suggestion]');

  // Toggle chatbot
  toggleBtn.addEventListener('click', () => toggleChatbot());
  closeBtn.addEventListener('click', () => toggleChatbot());

  // Send message on button click
  sendBtn.addEventListener('click', () => sendMessage());
  suggestions.forEach(button => button.addEventListener('click', () => {
    input.value = button.dataset.chatSuggestion || '';
    sendMessage();
  }));

  // Send message on Enter key
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });
}

/**
 * Toggle chatbot open/closed
 */
function toggleChatbot() {
  const container = document.getElementById('chatbot-container');
  isOpen = !isOpen;

  if (isOpen) {
    container.classList.add('open');
    document.getElementById('chatbot-input').focus();
  } else {
    container.classList.remove('open');
  }
}

/**
 * Send a message to the chatbot
 */
async function sendMessage() {
  const input = document.getElementById('chatbot-input');
  const message = input.value.trim();

  if (!message || isWaiting) return;
  const generation = conversationGeneration;
  const controller = new AbortController();
  activeRequestController = controller;

  // Clear input
  input.value = '';

  // Add user message to UI
  addMessage(message, 'user');

  // Disable input while waiting
  setWaiting(true);

  // Show typing indicator
  showTypingIndicator();

  try {
    // Call chatbot API
    const response = await fetch('/api/chatbot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        history: conversationHistory,
        context: contextProvider(message)
      }),
      signal: controller.signal
    });

    const data = await response.json();
    if (generation !== conversationGeneration) return;

    // Remove typing indicator
    removeTypingIndicator();

    if (!response.ok || data.error) {
      addMessage(data.error || 'The assistant is temporarily unavailable. Please try again.', 'bot', true);
    } else {
      // Add bot response
      addMessage(data.reply, 'bot');

      // Update conversation history
      conversationHistory.push(
        { role: 'user', content: message },
        { role: 'assistant', content: data.reply }
      );

      // Keep only last 10 messages in history (5 exchanges)
      if (conversationHistory.length > 10) {
        conversationHistory = conversationHistory.slice(-10);
      }
    }
  } catch (error) {
    if (generation !== conversationGeneration) return;
    removeTypingIndicator();
    addMessage('CampusNext could not reach Gemini. Check your connection and try again.', 'bot', true);
    console.error('CampusNext chatbot request failed.', {name: error?.name || 'Error'});
  } finally {
    if (generation === conversationGeneration) {
      activeRequestController = null;
      setWaiting(false);
    }
  }
}

/**
 * Add a message to the chat
 * @param {string} text - Message text
 * @param {string} sender - 'user' or 'bot'
 * @param {boolean} isError - Whether this is an error message
 */
function addMessage(text, sender, isError = false) {
  const messagesContainer = document.getElementById('chatbot-messages');

  const messageDiv = document.createElement('div');
  messageDiv.className = `chatbot-message ${sender}`;

  const bubble = document.createElement('div');
  bubble.className = `message-bubble ${isError ? 'message-error' : ''}`;
  bubble.textContent = text;

  messageDiv.appendChild(bubble);
  messagesContainer.appendChild(messageDiv);

  // Scroll to bottom
  messagesContainer.scrollTop = messagesContainer.scrollHeight;
}

/**
 * Show typing indicator
 */
function showTypingIndicator() {
  const messagesContainer = document.getElementById('chatbot-messages');

  const typingDiv = document.createElement('div');
  typingDiv.className = 'chatbot-message bot';
  typingDiv.id = 'typing-indicator';

  const typingBubble = document.createElement('div');
  typingBubble.className = 'typing-indicator';
  typingBubble.innerHTML = `
    <span class="typing-dot"></span>
    <span class="typing-dot"></span>
    <span class="typing-dot"></span>
  `;

  typingDiv.appendChild(typingBubble);
  messagesContainer.appendChild(typingDiv);

  // Scroll to bottom
  messagesContainer.scrollTop = messagesContainer.scrollHeight;
}

/**
 * Remove typing indicator
 */
function removeTypingIndicator() {
  const indicator = document.getElementById('typing-indicator');
  if (indicator) {
    indicator.remove();
  }
}

/**
 * Set waiting state
 * @param {boolean} waiting - Whether to enable waiting state
 */
function setWaiting(waiting) {
  isWaiting = waiting;
  const input = document.getElementById('chatbot-input');
  const sendBtn = document.getElementById('chatbot-send');

  if (input) input.disabled = waiting;
  if (sendBtn) sendBtn.disabled = waiting;
}

/**
 * Clear conversation history
 */
export function clearChatHistory() {
  conversationHistory = [];
  const messagesContainer = document.getElementById('chatbot-messages');
  if (!messagesContainer) return;
  messagesContainer.innerHTML = `
    <div class="chatbot-welcome">
      <h4>👋 Hello!</h4>
      <p>Ask about CampusNext or explore any topic—study help, coding, writing, general knowledge, and more. Campus-specific answers use available records.</p>
    </div>
  `;
}
