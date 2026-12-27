//! A fresh, verified loopback connection for each request, never a proxy or redirect.
mod http;
#[cfg(windows)]
mod windows;

use crate::{Error, Result, Transport};
#[cfg(windows)]
use std::{
    io::{BufReader, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    time::Duration,
};

pub struct Client {
    #[cfg(windows)]
    record: windows::Record,
    #[cfg(windows)]
    auth: String,
}

impl Client {
    #[cfg(windows)]
    pub fn discover(instance: Option<&str>, port: Option<u16>) -> Result<Self> {
        let record = windows::discover(instance, port)?;
        Ok(Self {
            record,
            auth: windows::token()?,
        })
    }
    #[cfg(not(windows))]
    pub fn discover(_: Option<&str>, _: Option<u16>) -> Result<Self> {
        Err(Error::usage("discovery: a local Windows host is required"))
    }
}

fn failed(_: std::io::Error) -> Error {
    Error::transport(
        "request failed or timed out; operation outcome may be unknown; inspect state and do not retry",
    )
}

impl Transport for Client {
    #[cfg(not(windows))]
    fn send(
        &mut self,
        _: &str,
        _: &str,
        _: Option<&[u8]>,
        _: Option<&str>,
    ) -> Result<(u16, Vec<u8>)> {
        Err(Error::usage("discovery: a local Windows host is required"))
    }

    #[cfg(windows)]
    fn send(
        &mut self,
        method: &str,
        path: &str,
        body: Option<&[u8]>,
        key: Option<&str>,
    ) -> Result<(u16, Vec<u8>)> {
        const TIMEOUT: Duration = Duration::from_secs(20);
        http::validate(method, path, body, key)?;
        let r = &self.record;
        let target = SocketAddr::from((Ipv4Addr::LOCALHOST, r.port));
        let mut stream = TcpStream::connect_timeout(&target, TIMEOUT).map_err(failed)?;
        stream.set_read_timeout(Some(TIMEOUT)).map_err(failed)?;
        stream.set_write_timeout(Some(TIMEOUT)).map_err(failed)?;
        let local = stream.local_addr().map_err(failed)?;
        // No headers until the exact server-side connection and its owning
        // process have both been checked again on this fresh socket.
        if local.ip() != Ipv4Addr::LOCALHOST
            || stream.peer_addr().map_err(failed)? != target
            || !windows::owns_port(r, Some(local.port()))
            || !windows::host_matches(r)
        {
            return Err(Error::usage(
                "discovery: host changed; stop and check state, never retry uncertain writes",
            ));
        }
        let headers = http::headers(r.port, method, path, &self.auth, body, key);
        stream.write_all(headers.as_bytes()).map_err(failed)?;
        if let Some(data) = body {
            stream.write_all(data).map_err(failed)?;
        }
        http::response(&mut BufReader::new(stream)).map_err(failed)
    }
}
