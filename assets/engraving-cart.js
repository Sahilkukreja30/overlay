/**
 * EngravingCart — AJAX cart controller for the Engraving add-on feature.
 *
 * Manages adding/removing the engraving variant (48572858400991) as a paired
 * line item alongside the main product. Handles quantity sync, orphan cleanup,
 * and cart drawer refresh.
 *
 * Usage:
 *   window.EngravingCart.addEngraving('John & Sarah', 2);
 *   window.EngravingCart.removeEngraving('John & Sarah');
 *   window.EngravingCart.syncQuantity('John & Sarah', 3);
 *   window.EngravingCart.cleanOrphanedEngravings();
 */

(function () {
  'use strict';

  const ENGRAVING_VARIANT_ID = 48572858400991;

  // Carts created before the fee variant was stored used this fixed variant.
  const feeVariantId = (item) => Number(item.properties?._engraving_variant_id || ENGRAVING_VARIANT_ID);
  const isFee = (item) => item.variant_id === feeVariantId(item);
  const feeKey = (item) => JSON.stringify([feeVariantId(item), item.properties['Engraving Text'], item.properties['Engraving Style'] || 'Normal']);

  const EngravingCart = {
    isFee,
    VARIANT_ID: ENGRAVING_VARIANT_ID,

    /**
     * Fetch the current cart state.
     * @returns {Promise<Object>} The cart JSON.
     */
    async getCart() {
      const res = await fetch('/cart.js', {
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
      });
      return res.json();
    },

    /**
     * Find an engraving line item by its "Engraving Text" property value.
     * @param {Object} cart - The cart object from /cart.js.
     * @param {string} engravingText - The text to match.
     * @returns {Object|undefined} The matching line item, or undefined.
     */
    findEngravingLine(cart, engravingText) {
      return cart.items.find(
        (item) =>
          isFee(item) &&
          item.properties &&
          item.properties['Engraving Text'] === engravingText
      );
    },

    /**
     * Find the unique line item key of an engraving item.
     * @param {Object} cart - The cart object.
     * @param {string} engravingText - The text to match.
     * @returns {string|null} Line item key, or null.
     */
    findEngravingLineKey(cart, engravingText) {
      const item = cart.items.find(
        (item) =>
          isFee(item) &&
          item.properties &&
          item.properties['Engraving Text'] === engravingText
      );
      return item ? item.key : null;
    },

    /**
     * Add the engraving variant to the cart.
     * @param {string} text - The engraving text.
     * @param {number} [quantity=1] - Number of engravings.
     * @returns {Promise<Object>} Response from /cart/add.js.
     */
    async addEngraving(text, quantity) {
      if (!text) return;
      quantity = quantity || 1;

      const body = {
        items: [
          {
            id: ENGRAVING_VARIANT_ID,
            quantity: quantity,
            properties: { 'Engraving Text': text },
          },
        ],
      };

      const res = await fetch('/cart/add.js', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      return res.json();
    },

    /**
     * Remove an engraving line item from the cart completely.
     * @param {string} engravingText - The engraving text to match.
     * @returns {Promise<void>}
     */
    async removeEngraving(engravingText) {
      if (!engravingText) return;

      const cart = await this.getCart();
      const lineKey = this.findEngravingLineKey(cart, engravingText);
      if (!lineKey) return;

      await fetch('/cart/change.js', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: lineKey, quantity: 0 }),
      });
    },

    /**
     * Update the quantity of an engraving line item.
     * @param {string} engravingText - The engraving text to match.
     * @param {number} newQty - The new quantity.
     * @returns {Promise<void>}
     */
    async syncQuantity(engravingText, newQty) {
      if (!engravingText) return;

      const cart = await this.getCart();
      const line = this.findEngravingLine(cart, engravingText);
      if (!line) return;

      // Only update if quantity actually differs
      if (line.quantity === newQty) return;

      if (newQty <= 0) {
        await this.removeEngraving(engravingText);
      } else {
        await fetch('/cart/change.js', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: line.key, quantity: newQty }),
        });
      }
    },

    /**
     * The master management function:
     * 1. Sums up all required engraving quantities from main products.
     * 2. Identifies engraving line items that no longer have a parent (orphans).
     * 3. Syncs quantities for active engravings and removes orphans.
     * 4. Refreshes the UI with latest sections.
     * 
     * @param {boolean} [forceRefresh=false] - Whether to force a UI refresh.
     * @param {Object} [providedCart=null] - Optional cart data to use.
     * @param {Object} [pendingUpdates=null] - Optional pending updates to bundle.
     */
    manageEngravings(forceRefresh = false, providedCart = null, pendingUpdates = null) {
      // Serialize runs: two overlapping syncs could both see a missing fee and add it twice.
      const run = () => this._manageEngravings(forceRefresh, providedCart, pendingUpdates);
      this._queue = (this._queue || Promise.resolve()).then(run, run);
      return this._queue;
    },

    async _manageEngravings(forceRefresh = false, providedCart = null, pendingUpdates = null) {
      // Always read the live cart. Event payloads can be partial (e.g. /cart/add.js
      // responses list only the added items) or stale once an earlier queued run has
      // changed the cart; either would make valid fee lines look orphaned and remove them.
      // providedCart is kept in the signature for existing callers but no longer trusted.
      const cart = await this.getCart();
      const requiredFees = new Map();
      const updates = pendingUpdates || {};
      let changed = !!pendingUpdates;

      if (!cart || !cart.items) return;

      // Apply pending updates locally for calculation
      if (pendingUpdates) {
        cart.items.forEach(item => {
          if (pendingUpdates[item.key] !== undefined) {
            item.quantity = pendingUpdates[item.key];
          }
        });
      }

      // Pass 1: Collect required quantities from main products
      cart.items.forEach((item) => {
        if (isFee(item)) return;
        const text = item.properties ? item.properties['Engraving Text'] : null;
        if (text) {
          const key = feeKey(item);
          const fee = requiredFees.get(key) || {
            id: feeVariantId(item),
            quantity: 0,
            properties: {
              'Engraving Text': text,
              'Engraving Style': item.properties['Engraving Style'] || 'Normal',
              _engraving_variant_id: String(feeVariantId(item)),
            },
          };
          fee.quantity += item.quantity;
          requiredFees.set(key, fee);
        }
      });

      // Pass 2: Identify engraving lines as active or orphaned
      cart.items.forEach((item) => {
        if (!isFee(item)) return;
        const text = item.properties ? item.properties['Engraving Text'] : null;
        
        const key = text && feeKey(item);
        if (requiredFees.has(key)) {
          const targetQty = requiredFees.get(key).quantity;
          if (item.quantity !== targetQty) {
            updates[item.key] = targetQty;
            changed = true;
          }
          requiredFees.delete(key);
        } else {
          // Orphan found
          updates[item.key] = 0;
          changed = true;
        }
      });

      // Pass 3: Engraved products with no fee line at all — add the missing fee
      const missing = Array.from(requiredFees.values()).filter((fee) => fee.quantity > 0);

      if (missing.length > 0) {
        try {
          const res = await fetch('/cart/add.js', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ items: missing }),
          });
          if (!res.ok) throw new Error(`Cart add failed (${res.status})`);
          changed = true;
        } catch (e) {
          console.warn('[EngravingCart] Could not add missing engraving fee', e);
        }
      }

      if (changed || forceRefresh) {
        // Collect sections to refresh
        const sectionIds = new Set();
        document.querySelectorAll('cart-items-component').forEach(el => {
          if (el.dataset.sectionId) sectionIds.add(el.dataset.sectionId);
        });

        const body = { updates };
        if (sectionIds.size > 0) {
          body.sections = Array.from(sectionIds).join(',');
          body.sections_url = window.location.pathname;
        }

        const res = await fetch('/cart/update.js', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        
        const responseData = await res.json();
        
        // Calculate visible count (excluding engravings)
        let visibleCount = 0;
        if (responseData.items) {
          responseData.items.forEach((item) => {
            if (!isFee(item)) {
              visibleCount += item.quantity;
            }
          });
        }

        // Notify other components
        document.dispatchEvent(new CustomEvent('cart:update', {
          bubbles: true,
          detail: { 
            resource: responseData,
            data: { 
              sections: responseData.sections || {},
              itemCount: visibleCount 
            } 
          }
        }));

        // Handle empty cart state visually
        const dialog = document.querySelector('.cart-drawer__dialog');
        if (dialog) {
          if (visibleCount === 0) {
            dialog.classList.add('cart-drawer--empty');
          } else {
            dialog.classList.remove('cart-drawer--empty');
          }
        }

        // Render sections immediately if returned
        if (responseData.sections) {
          this.renderSections(responseData.sections);
        } else {
          await this.refreshCartDrawer();
        }
      } else {
        this.updateCartBubble();
      }
    },

    /**
     * Render sections from a Shopify AJAX response.
     * @param {Object} sections - Map of section ID to HTML string.
     */
    renderSections(sections) {
      Object.keys(sections).forEach(id => {
        const html = sections[id];
        const currentSection = document.querySelector(`[data-section-id="${id}"]`);

        if (!currentSection || !html) return;

        const newDoc = new DOMParser().parseFromString(html, 'text/html');
        const newSection = newDoc.querySelector(`[data-section-id="${id}"]`);

        if (newSection) {
          currentSection.innerHTML = newSection.innerHTML;
        }
      });
      this.updateCartBubble();
    },

    /**
     * Refresh the cart drawer by re-rendering cart sections.
     * @returns {Promise<void>}
     */
    async refreshCartDrawer() {
      const sections = document.querySelectorAll('cart-items-component');
      const sectionIds = [];
      sections.forEach((section) => {
        const id = section.dataset.sectionId;
        if (id) sectionIds.push(id);
      });

      if (sectionIds.length === 0) return;

      // Fetch updated section HTML from Shopify's Section Rendering API.
      const params = new URLSearchParams();
      sectionIds.forEach((id) => params.append('sections', id));

      try {
        const res = await fetch(window.location.pathname + '?' + params.toString(), {
          credentials: 'same-origin',
          headers: { 'X-Requested-With': 'XMLHttpRequest' },
        });
        const sectionData = await res.json();

        this.renderSections(sectionData);
      } catch (e) {
        // Fallback: force page section re-render via the theme's section renderer
        try {
          // Try to use Shopify Section Rendering API directly
          const sectionParam = sectionIds.map((id) => 'sections=' + id).join('&');
          const sectionRes = await fetch(
            window.location.pathname + '?' + sectionParam,
            {
              credentials: 'same-origin',
              headers: { 'X-Requested-With': 'XMLHttpRequest' },
            }
          );
          const sectionData = await sectionRes.json();
          sectionIds.forEach((id) => {
            if (sectionData[id]) {
              const sectionEl = document.getElementById('shopify-section-' + id);
              if (sectionEl) {
                sectionEl.innerHTML = sectionData[id];
              }
            }
          });
        } catch (fallbackErr) {
          // Last resort: reload page
          console.warn('[EngravingCart] Could not refresh cart drawer', fallbackErr);
        }
      }

      // Update cart icon count
      this.updateCartBubble();
    },

    /**
     * Update the cart bubble count, excluding engraving items.
     */
    async updateCartBubble() {
      try {
        const cart = await this.getCart();
        let visibleCount = 0;
        cart.items.forEach((item) => {
          if (!isFee(item)) {
            visibleCount += item.quantity;
          }
        });

        // 1. Update the Cart Drawer heading specifically
        const drawerHeadingBubble = document.querySelector('.cart-drawer__heading .cart-bubble');
        if (drawerHeadingBubble) {
          drawerHeadingBubble.textContent = ((window.OverlayI18n && window.OverlayI18n.engraving && window.OverlayI18n.engraving.items_count) || '{{ count }} ITEMS').replace('{{ count }}', String(visibleCount).padStart(2, '0'));
        }

        // 2. Update the Header Cart Icon badge (numeric bubble)
        // Target the specific count element to preserve badge styling (background, etc.)
        const headerBubbles = document.querySelectorAll('.header-actions__cart-icon [ref="cartBubbleCount"]');
        headerBubbles.forEach((el) => {
          el.textContent = visibleCount;
          // Toggle visibility if count is 0
          el.classList.toggle('hidden', visibleCount === 0);
          const bubbleContainer = el.closest('.cart-bubble');
          if (bubbleContainer) {
            bubbleContainer.classList.toggle('visually-hidden', visibleCount === 0);
          }
        });
      } catch (e) {
        // Non-critical, fail silently
      }
    },
  };

  /**
   * Returns true when every engraved product in the cart has a matching fee line
   * with enough quantity to cover it.
   * @param {Object} cart
   */
  EngravingCart.feesAreCovered = function (cart) {
    const required = {};
    const paid = {};
    cart.items.forEach((item) => {
      const text = item.properties ? item.properties['Engraving Text'] : null;
      if (!text) return;
      const bucket = isFee(item) ? paid : required;
      const key = feeKey(item);
      bucket[key] = (bucket[key] || 0) + item.quantity;
    });
    return Object.keys(required).every((text) => (paid[text] || 0) >= required[text]);
  };

  /**
   * Sync the cart and confirm every engraving is charged. Used right before checkout.
   * @returns {Promise<boolean>}
   */
  EngravingCart.ensureFeesBeforeCheckout = async function () {
    await this.manageEngravings();
    const cart = await this.getCart();
    return this.feesAreCovered(cart);
  };

  // Expose globally
  window.EngravingCart = EngravingCart;

  // ==========================================================================
  // CHECKOUT GUARD — never let a cart with an unpaid engraving reach checkout
  // ==========================================================================

  let checkoutInFlight = false;

  document.addEventListener(
    'click',
    async (e) => {
      const trigger = e.target.closest('button[name="checkout"], input[name="checkout"], a[href^="/checkout"]');
      if (!trigger || trigger.closest('product-form-component')) return;
      if (checkoutInFlight) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }

      e.preventDefault();
      e.stopImmediatePropagation();
      checkoutInFlight = true;
      trigger.setAttribute('aria-busy', 'true');
      trigger.disabled = true;

      try {
        const ok = await EngravingCart.ensureFeesBeforeCheckout();
        if (ok) {
          window.location.href = '/checkout';
          return;
        }
        console.warn('[EngravingCart] Engraving fee could not be added; checkout blocked.');
        window.location.href = '/cart';
      } catch (err) {
        console.warn('[EngravingCart] Checkout guard failed', err);
        window.location.href = '/cart';
      } finally {
        checkoutInFlight = false;
        trigger.removeAttribute('aria-busy');
        trigger.disabled = false;
      }
    },
    true
  );

  // The cart page renders the checkout button disabled when Liquid detects a
  // missing fee (see snippets/cart-summary.liquid). Repair it as soon as we load.
  const repairOnLoad = () => {
    if (document.querySelector('[data-engraving-fee-missing]')) {
      EngravingCart.manageEngravings(true);
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', repairOnLoad);
  } else {
    repairOnLoad();
  }

  // ==========================================================================
  // EVENT LISTENERS — quantity sync + orphan cleanup after cart changes
  // ==========================================================================

  let syncDebounce = null;

  function debouncedSync(delay = 800) {
    clearTimeout(syncDebounce);
    syncDebounce = setTimeout(async () => {
      if (window.EngravingCart) {
        await window.EngravingCart.manageEngravings();
      }
    }, delay);
  }

  // Listen for theme cart events directly for faster response
  document.addEventListener('cart:update', (e) => {
    const cart = e.detail?.resource;
    if (cart && cart.items) {
      // If items were removed, sync immediately (shorter delay)
      window.EngravingCart.manageEngravings(false, cart);
    } else {
      debouncedSync(50);
    }
  });

  document.addEventListener('cart:add', (e) => {
    const cart = e.detail?.resource;
    if (cart && cart.items) {
      window.EngravingCart.manageEngravings(false, cart);
    } else {
      debouncedSync(800);
    }
  });

  // Observe cart drawer for changes (morph-based re-renders)
  const observeCartDrawer = () => {
    const drawer = document.querySelector('cart-items-component');
    if (!drawer) return;

    const observer = new MutationObserver((mutations) => {
      // If we see nodes being removed, sync faster
      const hasRemovals = mutations.some(m => m.removedNodes.length > 0);
      debouncedSync(hasRemovals ? 50 : 500);
    });

    observer.observe(drawer, { childList: true, subtree: true });
  };

  // Start observing when DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', observeCartDrawer);
  } else {
    observeCartDrawer();
  }

  // Also run cleanup when cart drawer opens
  document.addEventListener('click', (e) => {
    const cartTrigger = e.target.closest('cart-drawer-component button');
    if (cartTrigger) {
      setTimeout(debouncedSync, 500);
    }
  });
})();
