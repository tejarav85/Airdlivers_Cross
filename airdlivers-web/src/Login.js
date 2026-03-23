import { useState } from "react";
import { login } from "./api";

export default function Login({ setToken }) {
  const [form, setForm] = useState({ email: "", password: "" });

  const submit = async () => {
    const res = await login(form);

    if (res.token) {

      const fullToken = "Bearer " + res.token;

      localStorage.setItem("token", fullToken);
      setToken(fullToken);

    } else {
      alert(JSON.stringify(res));
    }
  };

  return (
    <div>
      <h2>Login</h2>

      <input placeholder="Email"
        onChange={e => setForm({ ...form, email: e.target.value })} />

      <input type="password" placeholder="Password"
        onChange={e => setForm({ ...form, password: e.target.value })} />

      <button onClick={submit}>Login</button>
    </div>
  );
}