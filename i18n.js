export function t(key, ...values) {
  return chrome.i18n.getMessage(key, values.map(String));
}

export function localizePage() {
  document.documentElement.lang = t('locale');
  for (const element of document.querySelectorAll('[data-i18n]')) {
    element.textContent = t(element.dataset.i18n);
  }
  for (const [dataAttribute, attribute] of [
    ['data-i18n-label', 'aria-label'], ['data-i18n-title', 'title'], ['data-i18n-placeholder', 'placeholder'],
  ]) {
    for (const element of document.querySelectorAll('[' + dataAttribute + ']')) {
      element.setAttribute(attribute, t(element.getAttribute(dataAttribute)));
    }
  }
}
