import { Brand, Footer, Link } from "../ui/Shell";

export function Privacy() {
  return (
    <div class="page">
      <header class="appbar"><Brand /><Link href="/" class="tab">Home</Link></header>
      <main class="prose">
        <h1>Data &amp; privacy</h1>
        <p class="lede muted">Plain answers about what Rack for Hevy reads, keeps and changes.</p>

        <h2>What Rack reads</h2>
        <p>When you connect, Hevy asks you to allow these permissions: read workouts, read routines, change routines, read exercises and read your profile. Rack uses them to read your routines, recent workouts, the history of the exercises in your routines, your username and your kg/lb setting.</p>

        <h2>What Rack changes in Hevy</h2>
        <p>Only routines you turn on. In them it changes set weights and rep ranges, and keeps one pinned note per exercise that starts with “Rack ·”. Notes you wrote yourself are left alone. Rack never edits or deletes workouts.</p>

        <h2>What Rack stores</h2>
        <ul>
          <li>Your Hevy user id and username, and your access tokens, encrypted.</li>
          <li>Your gym: equipment, its weights, and which exercise uses which equipment.</li>
          <li>A short progression state per exercise (for example, how many sessions in a row fell short).</li>
          <li>A history of the changes it made, with the before and after values, so you can undo them.</li>
          <li>The ids of workouts it has processed, so each one is handled once. Workout contents are read from Hevy when needed and not kept.</li>
          <li>The exercise names and logged weights it used to guess your gym.</li>
        </ul>

        <h2>How long</h2>
        <p>Until you disconnect. Disconnecting in <Link href="/app/settings">Settings</Link> deletes all of it immediately. If you remove Rack in Hevy's settings instead, everything is deleted the next time Rack tries to use it (for example, when you open Rack).</p>
        <p>Disconnecting in Rack does not remove the permission you granted in Hevy. To remove that too, open Hevy's settings, go to “Apps and AI plugins” and remove Rack there.</p>

        <h2>Who else sees it</h2>
        <p>No one. Rack runs on Cloudflare, which hosts the app and the database. Your data is never sold, shared, used for ads, combined with other people's data or used to train AI.</p>

        <h2>Not Hevy</h2>
        <p>Rack is an independent project built on Hevy's public API. Hevy doesn't make, endorse or support it.</p>
      </main>
      <Footer />
    </div>
  );
}
