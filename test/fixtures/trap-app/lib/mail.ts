import { Resend } from "resend";
export function send(token = process.env.MAIL_TOKEN) {
  return new Resend(token).emails.send({} as never);
}
