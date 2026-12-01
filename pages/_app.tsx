import '@/styles/globals.css';
import type { AppProps } from 'next/app';
import { Toaster } from 'react-hot-toast';
import Head from 'next/head';

export default function App({ Component, pageProps }: AppProps) {
  return (
    <>
      <Head>
        <title>ARS Live - Professional Streaming Application</title>
        <meta name="description" content="ARS Live - Professional 24/7 streaming application designed by Himanshu-HIVEcorp" />
        <meta name="author" content="Himanshu-HIVEcorp" />
        {/* public/favicon.svg exists (favicon.ico does not) — point here,
            otherwise every page load 404s on the icon. */}
        <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
      </Head>
      <Component {...pageProps} />
      <Toaster 
        position="top-right"
        toastOptions={{
          style: {
            background: '#262626',
            color: '#fafafa',
            border: '1px solid #404040',
          },
        }}
      />
    </>
  );
}