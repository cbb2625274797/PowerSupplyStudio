import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface DropdownOption {
  value: string;
  label: string;
  detail?: string;
  disabled?: boolean;
}

interface DropdownProps {
  ariaLabel: string;
  value: string;
  options: readonly DropdownOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  size?: 'regular' | 'compact' | 'minimal';
}

interface DropdownPlacement {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  above: boolean;
}

export function Dropdown({
  ariaLabel,
  value,
  options,
  onChange,
  placeholder = '请选择',
  disabled = false,
  className = '',
  size = 'regular',
}: DropdownProps) {
  const id = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const typeaheadRef = useRef({ text: '', at: 0 });
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [placement, setPlacement] = useState<DropdownPlacement | null>(null);
  const selectedIndex = options.findIndex((option) => option.value === value);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const selectedLabel = selected?.label ?? placeholder;
  const listboxId = `${id}-listbox`;
  const activeOptionId = activeIndex >= 0 ? `${id}-option-${activeIndex}` : undefined;

  const findEnabled = (start: number, direction: 1 | -1) => {
    if (options.length === 0) return -1;
    for (let step = 0; step < options.length; step += 1) {
      const index = (start + step * direction + options.length) % options.length;
      if (!options[index].disabled) return index;
    }
    return -1;
  };

  const openAt = (index = selectedIndex >= 0 ? selectedIndex : findEnabled(0, 1)) => {
    setActiveIndex(index >= 0 && !options[index]?.disabled ? index : findEnabled(0, 1));
    setOpen(true);
  };

  const choose = (index: number) => {
    const option = options[index];
    if (!option || option.disabled) return;
    onChange(option.value);
    setOpen(false);
  };

  useLayoutEffect(() => {
    if (!open) return;
    const updatePlacement = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const below = window.innerHeight - rect.bottom - 10;
      const above = rect.top - 10;
      const openAbove = below < 220 && above > below;
      setPlacement({
        top: openAbove ? rect.top - 6 : rect.bottom + 6,
        left: Math.max(8, Math.min(rect.left, window.innerWidth - rect.width - 8)),
        width: Math.min(rect.width, window.innerWidth - 16),
        maxHeight: Math.max(90, Math.min(320, openAbove ? above : below)),
        above: openAbove,
      });
    };
    updatePlacement();
    window.addEventListener('resize', updatePlacement);
    window.addEventListener('scroll', updatePlacement, true);
    return () => {
      window.removeEventListener('resize', updatePlacement);
      window.removeEventListener('scroll', updatePlacement, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (open && activeOptionId) {
      document.getElementById(activeOptionId)?.scrollIntoView({ block: 'nearest' });
    }
  }, [activeOptionId, open]);

  useLayoutEffect(() => {
    if (!open) return;
    const dismissOutside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && !rootRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', dismissOutside);
    return () => document.removeEventListener('pointerdown', dismissOutside);
  }, [open]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === 'Tab') {
      setOpen(false);
      return;
    }
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      setOpen(false);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        const initial = selectedIndex >= 0 ? selectedIndex : findEnabled(0, 1);
        setActiveIndex(initial);
        setOpen(true);
      } else {
        setActiveIndex((current) => findEnabled(Math.max(0, current) + (event.key === 'ArrowDown' ? 1 : -1), event.key === 'ArrowDown' ? 1 : -1));
      }
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      if (!open) setOpen(true);
      setActiveIndex(findEnabled(event.key === 'Home' ? 0 : options.length - 1, event.key === 'Home' ? 1 : -1));
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (open) choose(activeIndex);
      else openAt();
      return;
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && !/\s/.test(event.key)) {
      const now = Date.now();
      const previous = typeaheadRef.current.at > now - 700 ? typeaheadRef.current.text : '';
      const search = `${previous}${event.key}`.toLocaleLowerCase();
      typeaheadRef.current = { text: search, at: now };
      const start = selectedIndex >= 0 ? selectedIndex + 1 : 0;
      for (let offset = 0; offset < options.length; offset += 1) {
        const index = (start + offset) % options.length;
        if (!options[index].disabled && options[index].label.toLocaleLowerCase().startsWith(search)) {
          setActiveIndex(index);
          setOpen(true);
          break;
        }
      }
    }
  };

  const menu = open && placement ? createPortal(
    <div
      ref={menuRef}
      id={listboxId}
      className={`dropdown-menu${size === 'compact' ? ' dropdown-menu-compact' : ''}${placement.above ? ' dropdown-menu-above' : ''}`}
      role="listbox"
      aria-label={ariaLabel}
      style={{
        top: placement.top,
        left: placement.left,
        width: placement.width,
        maxHeight: placement.maxHeight,
        transform: placement.above ? 'translateY(-100%)' : undefined,
      }}
    >
      {options.map((option, index) => (
        <div
          id={`${id}-option-${index}`}
          key={`${option.value}-${index}`}
          className={`dropdown-option${index === activeIndex ? ' is-active' : ''}${option.value === value ? ' is-selected' : ''}`}
          role="option"
          aria-selected={option.value === value}
          aria-disabled={option.disabled || undefined}
          onMouseDown={(event) => event.preventDefault()}
          onMouseEnter={() => !option.disabled && setActiveIndex(index)}
          onClick={() => choose(index)}
        >
          <span className="dropdown-option-copy">
            <span className="dropdown-option-label">{option.label}</span>
            {option.detail && <span className="dropdown-option-detail">{option.detail}</span>}
          </span>
          {option.value === value && <Check className="dropdown-option-check" size={14} aria-hidden="true" />}
        </div>
      ))}
      {options.length === 0 && <div className="dropdown-empty">沒有可選項目</div>}
    </div>,
    document.body,
  ) : null;

  return (
    <div ref={rootRef} className={`dropdown dropdown-${size}${className ? ` ${className}` : ''}`}>
      <button
        ref={triggerRef}
        type="button"
        className={`dropdown-trigger${open ? ' is-open' : ''}${selected ? '' : ' is-placeholder'}`}
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-activedescendant={open ? activeOptionId : undefined}
        disabled={disabled}
        onClick={() => open ? setOpen(false) : openAt()}
        onKeyDown={handleKeyDown}
      >
        <span className="dropdown-current-copy">
          <span className="dropdown-current-label">{selectedLabel}</span>
          {selected?.detail && <span className="dropdown-current-detail">{selected.detail}</span>}
        </span>
        <ChevronDown className="dropdown-chevron" size={15} aria-hidden="true" />
      </button>
      {menu}
    </div>
  );
}
