import { useEffect } from 'react';
import { useRouter } from 'next/router';
import { checkSsrAuth } from '@/lib/authMiddleware';
import { GetServerSidePropsContext } from 'next';

export const getServerSideProps = async (context: GetServerSidePropsContext) => {
  // Shared SSR guard (review item 22b): the session-only check is
  // replaced — the DB row is re-read, so a blocked/deleted user (or a
  // session sealed before an admin password reset) is redirected to
  // login instead of seeing the page shell.
  const auth = await checkSsrAuth(context);
  if ('redirect' in auth) {
    return auth;
  }

  return {
    redirect: {
      destination: '/dashboard',
      permanent: false,
    },
  };
};

export default function HomePage() {
  const router = useRouter();

  useEffect(() => {
    router.push('/dashboard');
  }, [router]);

  return null;
}