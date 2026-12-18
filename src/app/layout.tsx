import './globals.css';
import type { Metadata } from 'next';
import { AnalyticsChoices } from '@/components/analytics-choices';

export const metadata: Metadata = {
  metadataBase: new URL('https://herostorybooks.com'),
  title: 'Hero Story Books',
  other: {
    'facebook-domain-verification': 'dzkmx7nu5p61nc7end6o4xj4cl5qvo',
  },
  description: 'Personalized hero story books that help children feel brave, seen, and celebrated.',
  icons: {
    icon: '/assets/logo-icon-only.png',
    apple: '/assets/logo-icon-only.png',
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="font-sans">
      <body className="bg-cream text-gray-900">
        <AnalyticsChoices />
        {children}
      </body>
    </html>
  );
}