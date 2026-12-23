import * as Vue from 'vue';
import { unrefElement, useElementHover, useFocusWithin } from '@vueuse/core';

export function useHoverPopover(isOpen: Vue.Ref<boolean>, isEnabled: () => boolean | undefined) {
  const trigger = Vue.shallowRef<HTMLElement | Vue.ComponentPublicInstance>();
  const content = Vue.shallowRef<HTMLElement>();
  const triggerHovered = useElementHover(() => unrefElement(trigger), { delayEnter: 150, delayLeave: 150 });
  const contentHovered = useElementHover(() => unrefElement(content), { delayLeave: 150, triggerOnRemoval: true });
  const { focused: contentFocused } = useFocusWithin(content);

  let openingFromHover = false;
  const openedByHover = Vue.ref(false);
  const isPinned = Vue.computed(() => isOpen.value && !openedByHover.value);

  Vue.watch(triggerHovered, hovered => {
    if (!isEnabled() || !hovered || isOpen.value) return;
    openingFromHover = true;
    isOpen.value = true;
  });

  Vue.watch(
    isOpen,
    open => {
      if (!open) return;
      openedByHover.value = openingFromHover;
      openingFromHover = false;
    },
    { flush: 'sync' },
  );

  Vue.watch([triggerHovered, contentHovered, contentFocused], ([overTrigger, overContent, focused]) => {
    if (!isEnabled() || !openedByHover.value) return;
    if (overTrigger || overContent || focused) return;
    isOpen.value = false;
  });

  function onAutoFocus(event: Event) {
    if (openedByHover.value) event.preventDefault();
  }

  function pinOpen() {
    openingFromHover = false;
    openedByHover.value = false;
    isOpen.value = true;
  }

  return { trigger, content, onAutoFocus, pinOpen, isPinned };
}
