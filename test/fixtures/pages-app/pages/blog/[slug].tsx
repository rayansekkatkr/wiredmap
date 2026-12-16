import { pool } from "../../lib/db";

export async function getServerSideProps() {
  return { props: { rows: await pool.query("select 1") } };
}

export default function Post() {
  return <p>Post</p>;
}
