document.addEventListener('DOMContentLoaded', () => {
  const settingsBtn = document.getElementById('settings-btn');
  const settingsPanel = document.getElementById('settings-panel');
  const saveSettingsBtn = document.getElementById('save-settings-btn');
  
  const baseUrlInput = document.getElementById('base-url');
  const apiKeyInput = document.getElementById('api-key');
  const modelNameInput = document.getElementById('model-name');
  const maxStepsInput = document.getElementById('max-steps');
  
  const chatContainer = document.getElementById('messages');
  const loadingIndicator = document.getElementById('loading');
  const userInput = document.getElementById('user-input');
  const sendBtn = document.getElementById('send-btn');
  const stopBtn = document.getElementById('stop-btn');

  let settings = {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
    maxSteps: 10
  };

  let isRunning = false;
  let shouldStop = false;
  let chatHistory = []; 

  chrome.storage.local.get(['baseUrl', 'apiKey', 'model', 'maxSteps'], (result) => {
    if (result.baseUrl) settings.baseUrl = result.baseUrl;
    if (result.apiKey) settings.apiKey = result.apiKey;
    if (result.model) settings.model = result.model;
    if (result.maxSteps) settings.maxSteps = result.maxSteps;

    baseUrlInput.value = settings.baseUrl;
    apiKeyInput.value = settings.apiKey;
    modelNameInput.value = settings.model;
    maxStepsInput.value = settings.maxSteps;
  });

  settingsBtn.addEventListener('click', () => {
    settingsPanel.classList.toggle('hidden');
  });

  saveSettingsBtn.addEventListener('click', () => {
    settings.baseUrl = baseUrlInput.value.trim() || 'https://api.openai.com/v1';
    settings.apiKey = apiKeyInput.value.trim();
    settings.model = modelNameInput.value.trim() || 'gpt-4o-mini';
    settings.maxSteps = parseInt(maxStepsInput.value, 10) || 10;

    chrome.storage.local.set(settings, () => {
      settingsPanel.classList.add('hidden');
      addMessage('System', 'Settings saved.');
    });
  });

  function addMessage(sender, text) {
    const msgDiv = document.createElement('div');
    msgDiv.classList.add('message');
    msgDiv.classList.add(sender === 'User' ? 'user' : 'agent');
    msgDiv.textContent = text;
    chatContainer.appendChild(msgDiv);
    chatContainer.scrollTop = chatContainer.scrollHeight;
  }

  stopBtn.addEventListener('click', () => {
    shouldStop = true;
    addMessage('System', 'Stopping agent...');
    stopBtn.classList.add('hidden');
    sendBtn.classList.remove('hidden');
  });

  sendBtn.addEventListener('click', handleStart);
  userInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleStart();
    }
  });

  async function handleStart() {
    const instruction = userInput.value.trim();
    if (!instruction) return;
    if (!settings.apiKey) {
      addMessage('System', 'Please set your API key in the settings first.');
      settingsPanel.classList.remove('hidden');
      return;
    }

    userInput.value = '';
    addMessage('User', `Goal: ${instruction}`);
    
    isRunning = true;
    shouldStop = false;
    chatHistory = []; 
    sendBtn.classList.add('hidden');
    stopBtn.classList.remove('hidden');
    loadingIndicator.classList.remove('hidden');

    let steps = 0;
    const MAX_STEPS = parseInt(settings.maxSteps, 10) || 10;
    let errorScreenshot = null;

    try {
      while (isRunning && !shouldStop && steps < MAX_STEPS) {
        steps++;
        addMessage('System', `--- Step ${steps} ---`);
        
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab) throw new Error("No active tab");

        const [{ result: pageContext }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: extractPageContext
        });

        const actionResponse = await callAIPlanner(instruction, pageContext, errorScreenshot);
        errorScreenshot = null; // Reset it after sending
        
        if (actionResponse.thought) {
          addMessage('Agent (Thought)', actionResponse.thought);
        }

        if (actionResponse && actionResponse.action) {
          if (actionResponse.action === 'done') {
            addMessage('Agent', actionResponse.message || "Goal accomplished!");
            break; 
          } else {
            addMessage('Agent', `Executing: ${actionResponse.action} on ${actionResponse.selector || 'page'}`);
            
            try {
              await executeActionOnPage(tab.id, actionResponse);
              chatHistory.push({
                step: steps,
                thought: actionResponse.thought,
                action_taken: actionResponse.action,
                target: actionResponse.selector,
                status: 'SUCCESS'
              });
            } catch (err) {
              addMessage('System', `Action failed: ${err.message}. Capturing screenshot for AI...`);
              
              // Capture screenshot to send on the next loop
              errorScreenshot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 50 });
              
              chatHistory.push({
                step: steps,
                thought: actionResponse.thought,
                action_taken: actionResponse.action,
                target: actionResponse.selector,
                status: `FAILED: ${err.message}`
              });
            }

            // Wait 2 seconds for page to react
            await new Promise(r => setTimeout(r, 2000));
          }
        } else {
          addMessage('Agent', "I couldn't figure out what action to take. Stopping.");
          break;
        }
      }

      if (steps >= MAX_STEPS) {
        addMessage('System', 'Max steps reached. Stopping to prevent infinite loop.');
      }
    } catch (error) {
      addMessage('Agent', `Error: ${error.message}`);
    } finally {
      isRunning = false;
      shouldStop = false;
      loadingIndicator.classList.add('hidden');
      stopBtn.classList.add('hidden');
      sendBtn.classList.remove('hidden');
    }
  }

  function extractPageContext() {
    const interactiveElements = document.querySelectorAll('button, a, input, select, textarea, [role="button"], [role="combobox"], [role="option"], [role="menuitem"], [tabindex]:not([tabindex="-1"])');
    const elementsData = [];
    
    interactiveElements.forEach((el, index) => {
      const id = el.id || `agent-el-${index}`;
      if (!el.id) el.id = id;
      
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && window.getComputedStyle(el).visibility !== 'hidden') {
        const tag = el.tagName.toLowerCase();
        let inputValue = undefined;
        let isEmpty = undefined;
        
        if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          inputValue = el.value || '';
          isEmpty = inputValue.trim() === '';
        }

        elementsData.push({
          id: id,
          role: el.getAttribute('role') || tag,
          type: el.type || undefined,
          name: (el.innerText || el.getAttribute('aria-label') || el.placeholder || '').trim().substring(0, 50),
          value: inputValue,
          is_empty: isEmpty,
          is_disabled: el.disabled || el.getAttribute('aria-disabled') === 'true',
          center_point: [Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2)]
        });
      }
    });
    
    return {
      title: document.title,
      url: window.location.href,
      page_text: document.body.innerText.substring(0, 4000),
      a11y_tree: elementsData
    };
  }

  async function callAIPlanner(goal, pageContext, errorScreenshotDataUrl) {
    const endpoint = `${settings.baseUrl.replace(/\/$/, '')}/chat/completions`;
    
    const systemPrompt = `You are an Autonomous Web Agent (Planner & Executor).
Your goal is to fulfill the User's Goal by interacting with the web browser step-by-step.
You are in a loop: Observation -> Thought -> Action.

You will receive:
1. User's Goal
2. Memory (Previous steps taken and their SUCCESS/FAILED status)
3. Observation (Current URL, Title, full Page Text to read validation errors/content, and Accessibility Tree of interactive elements)
4. Context Info (If the previous action failed, you will receive a screenshot to help you understand why).

You must analyze the Observation, consider what you have done in the Memory, and decide the ONE NEXT ATOMIC ACTION to take.
CRITICAL RULE: Do NOT fill in or type into fields that already have a value (where is_empty is false) unless the user explicitly requested it. Focus on filling the empty fields.
CRITICAL RULE: For custom dropdowns/comboboxes, be aware that some require you to 'type' to search for an option, while others just require a 'click' to open the menu, followed by a 'click' on the option element (which might appear as role='option' after opening).

Respond ONLY with a JSON object in this format (no markdown, no extra text):
{
  "thought": "Your chain of thought. What do you see? What did you just do? Did it fail? What should you do next?",
  "action": "click" | "type" | "scroll" | "done",
  "selector": "The EXACT id of the target element from the a11y_tree, e.g. 'agent-el-3'",
  "value": "Text to type (if action is 'type')",
  "message": "Final message to user if action is 'done'"
}`;

    const userPromptText = JSON.stringify({
      goal: goal,
      memory: chatHistory,
      observation: pageContext,
      info: errorScreenshotDataUrl ? "WARNING: Your previous action FAILED. Look at the attached screenshot to understand what the screen looks like and try a different approach." : "No errors."
    }, null, 2);

    let messages = [
      { role: 'system', content: systemPrompt }
    ];

    if (errorScreenshotDataUrl) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: userPromptText },
          { type: 'image_url', image_url: { url: errorScreenshotDataUrl } }
        ]
      });
    } else {
      messages.push({
        role: 'user',
        content: userPromptText
      });
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${settings.apiKey}`
      },
      body: JSON.stringify({
        model: settings.model,
        messages: messages,
        response_format: { type: "json_object" },
        temperature: 0
      })
    });

    if (!response.ok) {
      const errorData = await response.json();
      throw new Error(`API Error: ${errorData.error?.message || response.statusText}`);
    }

    const data = await response.json();
    let content = data.choices[0].message.content;
    
    const firstBrace = content.indexOf('{');
    const lastBrace = content.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace >= firstBrace) {
       content = content.substring(firstBrace, lastBrace + 1);
    }
    
    return JSON.parse(content);
  }

  async function executeActionOnPage(tabId, actionPayload) {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: async (payload) => {
        const action = payload.action;
        const selectorStr = payload.selector || '';
        const id = selectorStr.startsWith('#') ? selectorStr.slice(1) : selectorStr;
        
        const el = document.getElementById(id);
        
        if (action === 'scroll') {
          window.scrollBy({ top: 500, behavior: 'smooth' });
          return { success: true };
        }

        if (!el) {
          return { success: false, error: "Element not found: " + id };
        }

        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        
        // Setup fake cursor
        let cursor = document.getElementById('agent-fake-cursor');
        if (!cursor) {
          cursor = document.createElement('div');
          cursor.id = 'agent-fake-cursor';
          cursor.style.position = 'fixed';
          cursor.style.width = '24px';
          cursor.style.height = '24px';
          cursor.style.zIndex = '999999';
          cursor.style.pointerEvents = 'none';
          cursor.style.transition = 'all 0.5s ease-out';
          cursor.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M5.5 3.21V20.8C5.5 21.45 6.27 21.79 6.75 21.36L11.44 17.06C11.64 16.88 11.9 16.78 12.18 16.78H18.5C19.14 16.78 19.48 16.02 19.05 15.54L6.75 2.5C6.31 2.02 5.5 2.33 5.5 3.21Z" fill="black" stroke="white" stroke-width="2"/></svg>';
          // Start cursor at bottom right
          cursor.style.top = window.innerHeight + 'px';
          cursor.style.left = window.innerWidth + 'px';
          document.body.appendChild(cursor);
          // Force reflow
          cursor.getBoundingClientRect();
        }

        const rect = el.getBoundingClientRect();
        const targetX = rect.left + rect.width / 2;
        const targetY = rect.top + rect.height / 2;
        
        cursor.style.left = targetX + 'px';
        cursor.style.top = targetY + 'px';

        // Wait for cursor animation
        await new Promise(r => setTimeout(r, 600));

        // Hover effect (ripple)
        let ripple = document.createElement('div');
        ripple.style.position = 'fixed';
        ripple.style.width = '20px';
        ripple.style.height = '20px';
        ripple.style.borderRadius = '50%';
        ripple.style.backgroundColor = 'rgba(0, 102, 204, 0.5)';
        ripple.style.zIndex = '999998';
        ripple.style.pointerEvents = 'none';
        ripple.style.left = (targetX - 10) + 'px';
        ripple.style.top = (targetY - 10) + 'px';
        ripple.style.transition = 'all 0.3s ease-out';
        document.body.appendChild(ripple);
        
        setTimeout(() => {
          ripple.style.transform = 'scale(3)';
          ripple.style.opacity = '0';
        }, 10);
        setTimeout(() => ripple.remove(), 300);

        if (action === 'click') {
          el.click();
          el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
          el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
          el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
          return { success: true };
        } else if (action === 'type') {
          el.focus();
          el.value = payload.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { success: true };
        }

        return { success: false, error: "Unknown action: " + action };
      },
      args: [actionPayload]
    });

    if (result && !result.success) {
      throw new Error(result.error);
    }
  }
});
