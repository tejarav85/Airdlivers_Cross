import { useState } from "react";
import { register } from "./api";

export default function Register({ onRegistered }) {

  const [form, setForm] = useState({
    email: "",
    password: ""
  });

  const submit = async () => {

    const res = await register(form);

    if (res.success) {
      alert("Registered successfully!");
      onRegistered();   // 👈 THIS replaces goLogin
    } else {
      alert(JSON.stringify(res));
    }
  };

  return (
    <div>
      <h2>Register</h2>

      <input
        placeholder="Email"
        onChange={e => setForm({ ...form, email: e.target.value })}
      />

      <input
        type="password"
        placeholder="Password"
        onChange={e => setForm({ ...form, password: e.target.value })}
      />

      <button onClick={submit}>Register</button>
    </div>
  );
}