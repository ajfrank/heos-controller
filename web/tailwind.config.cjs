const path = require('node:path');
const { heroui } = require('@heroui/react');

module.exports = {
  content: [
    path.join(__dirname, 'index.html'),
    path.join(__dirname, 'src/**/*.{js,jsx}'),
    // Only scan the theme files for HeroUI components we actually import —
    // scanning all of dist/ emitted CSS for ~50 unused components (249KB → 78KB).
    // Add a name here when importing a new HeroUI component.
    path.join(
      __dirname,
      '../node_modules/@heroui/react/node_modules/@heroui/theme/dist/components/(button|card|chip|image|slider|spinner).js',
    ),
  ],
  darkMode: 'class',
  plugins: [
    heroui({
      defaultTheme: 'dark',
      defaultExtendTheme: 'dark',
      layout: {
        radius: { small: '8px', medium: '12px', large: '16px' },
      },
      themes: {
        dark: {
          colors: {
            background: '#0b0b0f',
            primary: { DEFAULT: '#1DB954', foreground: '#06200f' },
          },
        },
      },
    }),
  ],
};
