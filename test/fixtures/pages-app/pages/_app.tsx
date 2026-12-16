import { pool } from "../lib/db";

export default function App({ Component, pageProps }: any) {
  return <Component {...pageProps} />;
}

App.getInitialProps = async () => ({ users: await pool.query("select 1") });
