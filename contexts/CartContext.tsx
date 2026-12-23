'use client';

import { createContext, useContext, useReducer, useEffect, useRef, useState, ReactNode } from 'react';
import { resolveLineItem } from '@/data/products';
import { trackAddToCart, trackRemoveFromCart, type TrackItem } from '@/lib/track';

// Types
export interface CartItem {
  id: string;
  productId: string;
  productSlug: string;
  productName: string;
  productType: string;
  size: string;
  sizeDimensions: string;
  price: number;
  quantity: number;
  image: string;
}

interface CartState {
  items: CartItem[];
  isOpen: boolean;
}

type CartAction =
  | { type: 'ADD_ITEM'; payload: Omit<CartItem, 'id'> }
  | { type: 'REMOVE_ITEM'; payload: string }
  | { type: 'CLEAR_CART' }
  | { type: 'TOGGLE_DRAWER' }
  | { type: 'OPEN_DRAWER' }
  | { type: 'CLOSE_DRAWER' }
  | { type: 'HYDRATE'; payload: CartItem[] };

interface CartContextValue {
  state: CartState;
  addItem: (item: Omit<CartItem, 'id'>) => void;
  removeItem: (itemId: string) => void;
  clearCart: () => void;
  toggleCartDrawer: () => void;
  openCartDrawer: () => void;
  closeCartDrawer: () => void;
  itemCount: number;
  subtotal: number;
}

// Generate unique cart item ID
const generateCartItemId = (productId: string, size: string): string => {
  return `${productId}-${size.toLowerCase().replace(/\s/g, '-')}`;
};

/** A cart line as Google and Meta know it. */
export function toTrackItem(item: Omit<CartItem, 'id'>): TrackItem {
  return {
    id: item.productId,
    name: item.productName,
    variant: item.size,
    price: item.price,
    quantity: item.quantity,
  };
}

// Reducer
function cartReducer(state: CartState, action: CartAction): CartState {
  switch (action.type) {
    case 'ADD_ITEM': {
      const id = generateCartItemId(
        action.payload.productId,
        action.payload.size
      );

      // Check if item already exists
      const existingIndex = state.items.findIndex((item) => item.id === id);

      if (existingIndex > -1) {
        // Item exists - for mattresses, we don't increase quantity, just return current state
        return state;
      }

      // Add new item
      const newItem: CartItem = {
        ...action.payload,
        id,
      };

      return {
        ...state,
        items: [...state.items, newItem],
      };
    }

    case 'REMOVE_ITEM':
      return {
        ...state,
        items: state.items.filter((item) => item.id !== action.payload),
      };

    case 'CLEAR_CART':
      return {
        ...state,
        items: [],
      };

    case 'TOGGLE_DRAWER':
      return {
        ...state,
        isOpen: !state.isOpen,
      };

    case 'OPEN_DRAWER':
      return {
        ...state,
        isOpen: true,
      };

    case 'CLOSE_DRAWER':
      return {
        ...state,
        isOpen: false,
      };

    case 'HYDRATE':
      return {
        ...state,
        items: action.payload,
      };

    default:
      return state;
  }
}

// Initial state
const initialState: CartState = {
  items: [],
  isOpen: false,
};

// Context
const CartContext = createContext<CartContextValue | undefined>(undefined);

// Provider
export function CartProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(cartReducer, initialState);
  const [announcement, setAnnouncement] = useState('');
  const announceTimeout = useRef<number | undefined>(undefined);

  // Screen-reader announcements for cart mutations (WCAG 4.1.3).
  // Clear first so repeating the same message is re-announced.
  const announce = (message: string) => {
    window.clearTimeout(announceTimeout.current);
    setAnnouncement('');
    announceTimeout.current = window.setTimeout(() => setAnnouncement(message), 50);
  };

  // Hydrate from localStorage on mount. The price comes from the product data, not the saved
  // copy, so a cart saved before a price change shows what checkout will actually charge.
  // A line that's no longer for sale is dropped, since checkout would reject it anyway.
  useEffect(() => {
    // A browser set to refuse storage throws on the read itself. The cart then
    // simply starts empty and lasts for this visit.
    let stored: string | null = null;
    try {
      stored = localStorage.getItem('sleep6-cart');
    } catch {
      return;
    }
    if (stored) {
      try {
        const saved: CartItem[] = JSON.parse(stored);
        const items = saved.flatMap((item) => {
          const current = resolveLineItem(item);
          return current ? [{ ...item, price: current.price }] : [];
        });
        dispatch({ type: 'HYDRATE', payload: items });
      } catch (e) {
        console.error('Failed to parse cart from localStorage:', e);
      }
    }
  }, []);

  // Persist to localStorage on changes
  useEffect(() => {
    try {
      localStorage.setItem('sleep6-cart', JSON.stringify(state.items));
    } catch {
      // Storage refused or full: the cart still works, it is just not remembered.
    }
  }, [state.items]);

  // Actions
  const addItem = (item: Omit<CartItem, 'id'>) => {
    const id = generateCartItemId(item.productId, item.size);
    const exists = state.items.some((i) => i.id === id);
    dispatch({ type: 'ADD_ITEM', payload: item });
    if (!exists) trackAddToCart(toTrackItem(item));
    announce(
      exists
        ? `${item.productName}, ${item.size}, is already in your cart`
        : `Added ${item.productName}, ${item.size}, to cart`
    );
  };

  const removeItem = (itemId: string) => {
    const item = state.items.find((i) => i.id === itemId);
    dispatch({ type: 'REMOVE_ITEM', payload: itemId });
    if (item) trackRemoveFromCart([toTrackItem(item)]);
    announce(
      item
        ? `Removed ${item.productName}, ${item.size}, from cart`
        : 'Item removed from cart'
    );
  };

  const clearCart = () => {
    dispatch({ type: 'CLEAR_CART' });
    announce('Cart cleared');
  };

  const toggleCartDrawer = () => {
    dispatch({ type: 'TOGGLE_DRAWER' });
  };

  const openCartDrawer = () => {
    dispatch({ type: 'OPEN_DRAWER' });
  };

  const closeCartDrawer = () => {
    dispatch({ type: 'CLOSE_DRAWER' });
  };

  // Computed values
  const itemCount = state.items.reduce((sum, item) => sum + item.quantity, 0);
  const subtotal = state.items.reduce((sum, item) => sum + item.price * item.quantity, 0);

  const value: CartContextValue = {
    state,
    addItem,
    removeItem,
    clearCart,
    toggleCartDrawer,
    openCartDrawer,
    closeCartDrawer,
    itemCount,
    subtotal,
  };

  return (
    <CartContext.Provider value={value}>
      {children}
      {/* data-live-region: excluded from the cart drawer's inert effect */}
      <div role="status" aria-live="polite" className="sr-only" data-live-region>
        {announcement}
      </div>
    </CartContext.Provider>
  );
}

// Hook
export function useCart() {
  const context = useContext(CartContext);
  if (context === undefined) {
    throw new Error('useCart must be used within a CartProvider');
  }
  return context;
}
