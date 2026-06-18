document.addEventListener('DOMContentLoaded', () => {
  const settingsBtn = document.getElementById('settings-btn');
  const settingsPanel = document.getElementById('settings-panel');
  const saveSettingsBtn = document.getElementById('save-settings-btn');
  
  const baseUrlInput = document.getElementById('base-url');
  const apiKeyInput = document.getElementById('api-key');
  const modelNameInput = document.getElementById('model-name');
  
  const chatContainer = document.getElementById('messages');
  const loadingIndicator = document.getElementById('loading');
  const userInput = document.getElementById('user-input');
  const sendBtn = document.getElementById('send-btn');
  const stopBtn = document.getElementById('stop-btn');

  let settings = {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini'
  };

  let isRunning = false;
  let shouldStop = false;
  let chatHistory = []; // To keep memory of what it has done

  // Load settings
  chrome.storage.local.get(['baseUrl', 'apiKey', 'model'], (result) => {
    if (result.baseUrl) settings.baseUrl = result.baseUrl;
    if (result.apiKey) settings.apiKey = result.apiKey;
    if (result.model) settings.model = result.model;

    baseUrlInput.value = settings.baseUrl;
    apiKeyInput.value = settings.apiKey;
    modelNameInput.value = settings.model;
  });

  settingsBtn.addEventListener('click', () => {
    settingsPanel.classList.toggle('hidden');
  });

  saveSettingsBtn.addEventListener('click', () => {
    settings.baseUrl = baseUrlInput.value.trim() || 'https://api.openai.com/v1';
    settings.apiKey = apiKeyInput.value.trim();
    settings.model = modelNameInput.value.trim() || 'gpt-4o-mini';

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
    
    // Reset state for new run
    isRunning = true;
    shouldStop = false;
    chatHistory = []; 
    sendBtn.classList.add('hidden');
    stopBtn.classList.remove('hidden');
    loadingIndicator.classList.remove('hidden');

    let steps = 0;
    const MAX_STEPS = 10;

    try {
      while (isRunning && !shouldStop && steps < MAX_STEPS) {
        steps++;
        addMessage('System', `--- Step ${steps} ---`);
        
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab) throw new Error("No active tab");

        // 1. Observation: Inject content script to get page context
        const [{ result: pageContext }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: extractPageContext
        });

        // 2. Think: Call API with Goal, Memory, and Observation
        const actionResponse = await callAIPlanner(instruction, pageContext);
        
        // 3. Log thought
        if (actionResponse.thought) {
          addMessage('Agent (Thought)', actionResponse.thought);
        }

        // 4. Action: Handle the action returned by AI
        if (actionResponse && actionResponse.action) {
          if (actionResponse.action === 'done') {
            addMessage('Agent', actionResponse.message || "Goal accomplished!");
            break; // Exit loop
          } else {
            addMessage('Agent', `Executing: ${actionResponse.action} on ${actionResponse.selector || 'page'}`);
            await executeActionOnPage(tab.id, actionResponse);
            
            // Add to history
            chatHistory.push({
              step: steps,
              thought: actionResponse.thought,
              action_taken: actionResponse.action,
              target: actionResponse.selector
            });

            // Wait 2 seconds for page to react/load before next observation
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

  // This function runs in the context of the web page
  function extractPageContext() {
    // Simplify the DOM to only interactive elements to save tokens
    const interactiveElements = document.querySelectorAll('button, a, input, select, textarea, [role="button"], [role="combobox"], [role="option"], [role="menuitem"], [tabindex]:not([tabindex="-1"])');
    const elementsData = [];
    
    interactiveElements.forEach((el, index) => {
      const id = el.id || `agent-el-${index}`;
      if (!el.id) el.id = id;
      
      const rect = el.getBoundingClientRect();
      // Only get visible elements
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
          center_point: [Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2)]
        });
      }
    });
    
    return {
      title: document.title,
      url: window.location.href,
      a11y_tree: elementsData
    };
  }

  async function callAIPlanner(goal, pageContext) {
    const endpoint = `${settings.baseUrl.replace(/\/$/, '')}/chat/completions`;
    
    const systemPrompt = `You are an Autonomous Web Agent (Planner & Executor).
Your goal is to fulfill the User's Goal by interacting with the web browser step-by-step.
You are in a loop: Observation -> Thought -> Action.

You will receive:
1. User's Goal
2. Memory (Previous steps taken)
3. Observation (Current URL, Title, and Accessibility Tree of interactive elements)

You must analyze the Observation, consider what you have done in the Memory, and decide the ONE NEXT ATOMIC ACTION to take.
CRITICAL RULE: Do NOT fill in or type into fields that already have a value (where is_empty is false) unless the user explicitly requested it. Focus on filling the empty fields.
CRITICAL RULE: For custom dropdowns/comboboxes, be aware that some require you to 'type' to search for an option, while others just require a 'click' to open the menu, followed by a 'click' on the option element (which might appear as role='option' after opening).

Respond ONLY with a JSON object in this format (no markdown, no extra text):
{
  "thought": "Your chain of thought. What do you see? What did you just do? What should you do next?",
  "action": "click" | "type" | "scroll" | "done",
  "selector": "The EXACT id of the target element from the a11y_tree, e.g. 'agent-el-3'",
  "value": "Text to type (if action is 'type')",
  "message": "Final message to user if action is 'done'"
}`;

    const userPrompt = JSON.stringify({
      goal: goal,
      memory: chatHistory,
      observation: pageContext
    }, null, 2);

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${settings.apiKey}`
      },
      body: JSON.stringify({
        model: settings.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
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
    
    // Attempt to extract JSON if model wrapped it in markdown or added extra text
    const firstBrace = content.indexOf('{');
    const lastBrace = content.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace >= firstBrace) {
       content = content.substring(firstBrace, lastBrace + 1);
    }
    
    return JSON.parse(content);
  }

  async function executeActionOnPage(tabId, actionPayload) {
    await chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: (payload) => {
        const action = payload.action;
        const selectorStr = payload.selector || '';
        const id = selectorStr.startsWith('#') ? selectorStr.slice(1) : selectorStr;
        
        const el = document.getElementById(id);
        
        if (action === 'click') {
          if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            const oldOutline = el.style.outline;
            el.style.outline = '3px solid red';
            setTimeout(() => { if(el) el.style.outline = oldOutline; }, 1000);
            
            el.click();
            el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
            el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
            el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
          } else {
            console.error("Element not found: ", id);
            alert("Agent Error: Element not found -> " + id);
          }
        } else if (action === 'type') {
          if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            const oldOutline = el.style.outline;
            el.style.outline = '3px solid blue';
            setTimeout(() => { if(el) el.style.outline = oldOutline; }, 1000);

            el.focus();
            el.value = payload.value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            
            // Optionally dispatch enter key if needed, or rely on next action
          } else {
            console.error("Element not found: ", id);
            alert("Agent Error: Element not found -> " + id);
          }
        } else if (action === 'scroll') {
          window.scrollBy({ top: 500, behavior: 'smooth' });
        }
      },
      args: [actionPayload]
    });
  }
});
