export const workspaceText = (vietnamese: string, english: string) => {
  const language =
    typeof window === 'undefined'
      ? 'vi'
      : window.localStorage.getItem('lang');

  return language === 'en' ? english : vietnamese;
};
